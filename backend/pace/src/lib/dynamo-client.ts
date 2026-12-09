import { DynamoDBClient } from '@aws-sdk/client-dynamodb';
import {
  DynamoDBDocumentClient,
  GetCommand,
  QueryCommand,
  PutCommand,
  UpdateCommand,
  DeleteCommand,
  TransactWriteCommand,
} from '@aws-sdk/lib-dynamodb';
import { ConditionalCheckFailedException } from '@aws-sdk/client-dynamodb';
import { Logger } from '@aws-lambda-powertools/logger';
import { AnalysisOutput, Disposition, DispositionSchema } from './analysis-schema.js';
import { computeCanonicalVerdict } from './verdict.js';
import {
  buildAuditEvent,
  formatAuditEventSortKey,
  AUDIT_EVENT_SK_PREFIX,
  isImmutableSortKey,
  type AuditEvent,
  type AuditEventInput,
} from './audit-event.js';
import { FAST_CLIENT_CONFIG } from './aws-client-config.js';

// Framework metadata interface (inline to avoid module resolution issues)
interface FrameworkMetadata {
  id: string;
  name: string;
  version: string;
  description: string;
  controlCount: number;
  s3Key: string;
  families: string[];
  createdAt: string;
  updatedAt: string;
}

const logger = new Logger({ serviceName: 'dynamo-client' });

// Initialize DynamoDB Document Client.
// FAST_CLIENT_CONFIG because this module is imported by the 10s-timeout
// handlers as well as the 900s process-evaluation handler (#96).
const client = new DynamoDBClient({ ...FAST_CLIENT_CONFIG });
const docClient = DynamoDBDocumentClient.from(client, {
  marshallOptions: {
    removeUndefinedValues: true,
    convertClassInstanceToMap: true,
  },
});

const TABLE_NAME = process.env.TABLE_NAME || 'PaceTable';

// ---------------------------------------------------------------------
// Tamper-evidence enforcement — the guarded write path
// (pace-review-and-adjudication task 8.3, Req 7.7)
// ---------------------------------------------------------------------
//
// THE ENFORCEMENT POINT. Every PACE DynamoDB write in this module goes through
// `sendWrite` instead of calling `docClient.send` directly. `sendWrite`
// inspects the command and REFUSES — before the AWS call — any UpdateItem or
// DeleteItem whose target `Key.SK` is an immutable item (the original
// `SNAPSHOT` or an append-only `AUDITEVENT#…`, per `isImmutableSortKey`). This
// makes append-only / write-once STRUCTURAL: no handler, present or future, can
// silently rewrite the audit baseline or the decision history, because the one
// shared write path they all funnel through will not issue the mutation.
//
// This is DEFENSE-IN-DEPTH on top of the conditional puts already guarding the
// snapshot (`attribute_not_exists(SK)`, write-once) and each audit event
// (`attribute_not_exists(SK)`, append-only) — those stop an accidental
// overwrite via Put; this stops a deliberate or accidental Update/Delete.
//
// SCOPE (deliberately narrow):
//   - PutCommand    is NEVER blocked. Append (audit event) and create-once
//                   (snapshot) are exactly how these immutable items are
//                   legitimately written; the conditional expression already
//                   makes those puts safe.
//   - GetCommand / QueryCommand are reads and are NEVER routed here / blocked.
//   - UpdateCommand / DeleteCommand against a MUTABLE SK (METADATA, RESULTS,
//                   REVIEW, DISPOSITION#…) pass through untouched — a reviewer
//                   changing a disposition and `deleteEvaluation` removing
//                   METADATA/RESULTS keep working.
//   - UpdateCommand / DeleteCommand against SNAPSHOT or AUDITEVENT#… THROW
//                   `ImmutableItemError` before any AWS call.

/**
 * Thrown when a caller attempts to UpdateItem or DeleteItem an append-only /
 * write-once item (a `SNAPSHOT` or an `AUDITEVENT#…`). Typed so callers/tests
 * can assert the tamper-evidence guarantee precisely rather than string-match.
 */
export class ImmutableItemError extends Error {
  constructor(
    public readonly operation: 'UpdateItem' | 'DeleteItem',
    public readonly sortKey: string
  ) {
    super(
      `${operation} rejected: item with SK "${sortKey}" is append-only / write-once and cannot be modified or deleted (tamper-evidence, Req 7.7)`
    );
    this.name = 'ImmutableItemError';
  }
}

/**
 * The pure tamper-evidence CHECK: given a DynamoDB write command, throw
 * `ImmutableItemError` if it is an Update/Delete against an immutable item.
 *
 * Extracted (and exported) so the guard decision is unit-testable OFFLINE with
 * no DynamoDB round-trip and no stubbing — pass a plain command object and
 * assert it throws (or does not). `sendWrite` calls this immediately before the
 * AWS call. Only Update/Delete are inspected; a PutCommand (append/create-once)
 * is always allowed and returns without throwing.
 */
export function assertWriteAllowed(
  command: UpdateCommand | DeleteCommand | PutCommand
): void {
  const operation =
    command instanceof UpdateCommand
      ? 'UpdateItem'
      : command instanceof DeleteCommand
        ? 'DeleteItem'
        : null;

  // Only Update/Delete are guarded; Put (append/create-once) is always allowed.
  if (operation === null) return;

  const sk = (command as UpdateCommand | DeleteCommand).input?.Key?.SK;
  if (typeof sk === 'string' && isImmutableSortKey(sk)) {
    throw new ImmutableItemError(operation, sk);
  }
}

/**
 * Pluggable underlying sender behind the guard. Defaults to `docClient.send`;
 * a test can swap it (the `deps`-seam convention) for a recording stub to
 * assert exactly which commands got PAST the guard — without any AWS
 * credentials or network. Production never reassigns this.
 */
export const writeSeam = {
  send: (command: UpdateCommand | DeleteCommand | PutCommand): Promise<unknown> =>
    docClient.send(command as any),
};

/**
 * The guarded write facade every UpdateCommand/DeleteCommand (and PutCommand)
 * in this module routes through.
 *
 * It runs `assertWriteAllowed` (which throws `ImmutableItemError` for an
 * Update/Delete against a `SNAPSHOT`/`AUDITEVENT#…` item) BEFORE handing the
 * command to the underlying sender — so a blocked mutation never reaches
 * DynamoDB. PutCommand is always allowed (append/create-once); reads never come
 * through here.
 */
async function sendWrite(
  command: UpdateCommand | DeleteCommand | PutCommand
): Promise<unknown> {
  assertWriteAllowed(command);
  return writeSeam.send(command);
}

/**
 * Get framework by ID
 * @param id Framework identifier (e.g., "nist-800-171")
 * @returns Framework metadata or null if not found
 */
export async function getFrameworkById(id: string): Promise<FrameworkMetadata | null> {
  try {
    logger.info('Getting framework by ID', { id });

    const result = await docClient.send(
      new GetCommand({
        TableName: TABLE_NAME,
        Key: {
          PK: `FRAMEWORK#${id}`,
          SK: 'METADATA',
        },
      })
    );

    if (!result.Item) {
      logger.info('Framework not found', { id });
      return null;
    }

    logger.info('Framework retrieved', { id });
    return result.Item as FrameworkMetadata;
  } catch (error) {
    logger.error('Error getting framework', { id, error });
    throw error;
  }
}

/**
 * List all frameworks
 * Uses GSI1 to query all framework metadata records
 * @returns Array of framework metadata
 */
export async function listFrameworks(): Promise<FrameworkMetadata[]> {
  try {
    logger.info('Listing all frameworks');

    const result = await docClient.send(
      new QueryCommand({
        TableName: TABLE_NAME,
        IndexName: 'GSI1',
        KeyConditionExpression: 'GSI1PK = :pk AND begins_with(GSI1SK, :sk)',
        ExpressionAttributeValues: {
          ':pk': 'POLICY',
          ':sk': 'META#',
        },
      })
    );

    const frameworks = (result.Items || []).map((item: any) => ({
      id: item.id,
      name: item.name,
      version: item.version || '1.0',
      description: item.frameworkType || item.framework || item.name,
      controlCount: item.controlCount || 0,
      s3Key: item.s3Key,
      families: item.tags || item.families || [],
      createdAt: item.createdAt,
      updatedAt: item.updatedAt,
    }));
    logger.info('Frameworks listed', { count: frameworks.length });

    return frameworks;
  } catch (error) {
    logger.error('Error listing frameworks', { error });
    throw error;
  }
}

/**
 * Create evaluation record in DynamoDB
 * @param evaluationId Unique evaluation identifier
 * @param userId User ID from Cognito JWT
 * @param serviceName AWS service being evaluated
 * @param policyIds Array of policy document IDs
 */
export async function createEvaluation(
  evaluationId: string,
  userId: string,
  serviceName: string,
  policyIds: string[]
): Promise<void> {
  try {
    logger.info('Creating evaluation', { evaluationId, serviceName, policyCount: policyIds.length });

    const timestamp = new Date().toISOString();

    await docClient.send(
      new PutCommand({
        TableName: TABLE_NAME,
        Item: {
          PK: `EVALUATION#${evaluationId}`,
          SK: 'METADATA',
          GSI1PK: 'EVALUATION',
          GSI1SK: `META#${timestamp}`,
          evaluationId,
          userId,
          serviceName,
          policyIds,
          status: 'pending',
          currentStage: '',
          createdAt: timestamp,
          updatedAt: timestamp,
        },
      })
    );

    logger.info('Evaluation created', { evaluationId });
  } catch (error) {
    logger.error('Error creating evaluation', { evaluationId, error });
    throw error;
  }
}

/**
 * Update evaluation status and current stage
 * @param evaluationId Unique evaluation identifier
 * @param status Evaluation status (pending/processing/complete/failed)
 * @param currentStage Current processing stage description
 */
export async function updateEvaluationStatus(
  evaluationId: string,
  status: string,
  currentStage: string
): Promise<void> {
  try {
    logger.info('Updating evaluation status', { evaluationId, status, currentStage });

    await sendWrite(
      new UpdateCommand({
        TableName: TABLE_NAME,
        Key: {
          PK: `EVALUATION#${evaluationId}`,
          SK: 'METADATA',
        },
        UpdateExpression: 'SET #status = :status, #currentStage = :stage, #updatedAt = :timestamp',
        ExpressionAttributeNames: {
          '#status': 'status',
          '#currentStage': 'currentStage',
          '#updatedAt': 'updatedAt',
        },
        ExpressionAttributeValues: {
          ':status': status,
          ':stage': currentStage,
          ':timestamp': new Date().toISOString(),
        },
      })
    );

    logger.info('Evaluation status updated', { evaluationId, status });
  } catch (error) {
    logger.error('Error updating evaluation status', { evaluationId, error });
    throw error;
  }
}

// ---------------------------------------------------------------------
// Review lifecycle (pace-review-and-adjudication task 4, Req 4.1)
// ---------------------------------------------------------------------

/**
 * The review-lifecycle states of an evaluation.
 *
 * This is a SEPARATE axis from the assessment-phase `status`
 * (`pending` | `processing` | `failed`), stored in its own `reviewStatus`
 * attribute on the METADATA item — matching the Data Models ER diagram in
 * the design. Keeping the two axes distinct avoids overloading one
 * free-form `status` string with two unrelated lifecycles:
 *
 *   - `status`       : did the AI assessment run?  (pending/processing/failed)
 *   - `reviewStatus` : where is it in human review? (the values below)
 *
 * On assessment completion the evaluation lands in `pending_review` and is
 * NOT published (Req 4.1). The remaining transitions (`in_review`,
 * `rejected`, `published`) and their guards are wired by later tasks
 * (5–10); this task only makes the states representable and lands
 * `pending_review` correctly.
 */
export type ReviewStatus =
  | 'pending_review'
  | 'in_review'
  | 'rejected'
  | 'published';

/** The set of legal review statuses, for runtime validation. */
export const REVIEW_STATUS_VALUES: readonly ReviewStatus[] = [
  'pending_review',
  'in_review',
  'rejected',
  'published',
] as const;

/**
 * Narrowing guard: is `value` a legal ReviewStatus?
 *
 * Exported and pure so later tasks (and their tests) validate a status
 * string without hand-rolling the literal set. Callers should use this
 * rather than string-comparing against inline literals so the vocabulary
 * has a single source of truth.
 */
export function isReviewStatus(value: unknown): value is ReviewStatus {
  return (
    typeof value === 'string' &&
    (REVIEW_STATUS_VALUES as readonly string[]).includes(value)
  );
}

/**
 * Set the review-lifecycle state on an evaluation's METADATA item.
 *
 * Writes the distinct `reviewStatus` attribute (NOT the assessment-phase
 * `status`). Rejects an unknown status up front so a typo can never land a
 * bogus lifecycle value in the table — later tasks call this instead of
 * hand-writing status strings.
 *
 * NOTE: this task does not implement the transition GUARDS (e.g.
 * `in_review → approving` requires all findings dispositioned); it only
 * sets the field. The guarded transition logic is task 7.
 *
 * @param evaluationId Unique evaluation identifier
 * @param reviewStatus One of the ReviewStatus literals
 */
export async function setReviewStatus(
  evaluationId: string,
  reviewStatus: ReviewStatus
): Promise<void> {
  if (!isReviewStatus(reviewStatus)) {
    throw new Error(`Invalid reviewStatus: ${String(reviewStatus)}`);
  }

  try {
    logger.info('Setting review status', { evaluationId, reviewStatus });

    await sendWrite(
      new UpdateCommand({
        TableName: TABLE_NAME,
        Key: {
          PK: `EVALUATION#${evaluationId}`,
          SK: 'METADATA',
        },
        UpdateExpression: 'SET #reviewStatus = :reviewStatus, #updatedAt = :timestamp',
        ExpressionAttributeNames: {
          '#reviewStatus': 'reviewStatus',
          '#updatedAt': 'updatedAt',
        },
        ExpressionAttributeValues: {
          ':reviewStatus': reviewStatus,
          ':timestamp': new Date().toISOString(),
        },
      })
    );

    logger.info('Review status set', { evaluationId, reviewStatus });
  } catch (error) {
    logger.error('Error setting review status', { evaluationId, reviewStatus, error });
    throw error;
  }
}

/**
 * Read just the review-lifecycle state (`reviewStatus`) off an evaluation's
 * METADATA item, or null if the evaluation (or the attribute) does not exist.
 *
 * A focused reader so the action layer can decide whether opening review should
 * advance `pending_review → in_review` without over-projecting via
 * `getEvaluationStatus` (whose contract is the assessment-phase status). Pure
 * of business logic — just the field.
 *
 * @param evaluationId Unique evaluation identifier
 */
export async function getReviewStatus(
  evaluationId: string
): Promise<ReviewStatus | null> {
  try {
    const result = await docClient.send(
      new GetCommand({
        TableName: TABLE_NAME,
        Key: {
          PK: `EVALUATION#${evaluationId}`,
          SK: 'METADATA',
        },
        ProjectionExpression: 'reviewStatus',
      })
    );
    const value = result.Item?.reviewStatus;
    return isReviewStatus(value) ? value : null;
  } catch (error) {
    logger.error('Error getting review status', { evaluationId, error });
    throw error;
  }
}

// ---------------------------------------------------------------------
// Immutable original snapshot (pace-review-and-adjudication task 4,
// Req 4.2 / 4.3 / 7.4)
// ---------------------------------------------------------------------

/**
 * Persist the original, as-generated AI assessment output to an immutable
 * snapshot record under the evaluation (`PK: EVALUATION#{id}`, `SK: SNAPSHOT`).
 *
 * The snapshot is the audit baseline: every later human edit (task 5) is
 * diffed against it, and the raw AI posture (findings + framework verdicts)
 * stays recoverable even after the adjusted posture is computed (Req 7.4).
 * It is written ONCE, at assessment completion, BEFORE the evaluation is
 * ever opened for review — so no edit can precede it.
 *
 * WRITE-ONCE / immutable: the PutCommand carries a
 * `attribute_not_exists(SK)` condition, so a second attempt (e.g. an
 * at-least-once duplicate delivery of the async assessment event) does NOT
 * overwrite an existing snapshot — the condition fails and we treat it as a
 * benign no-op. There is deliberately NO update or delete path for the
 * snapshot in this module; full cross-handler append-only ENFORCEMENT
 * (rejecting UpdateItem/DeleteItem on SNAPSHOT/AUDITEVENT items) is task 8.
 *
 * @param evaluationId Unique evaluation identifier
 * @param originalOutput The raw AnalysisOutput exactly as produced by the
 *   assessment phase (raw findings + raw framework verdicts).
 */
export async function writeOriginalSnapshot(
  evaluationId: string,
  originalOutput: AnalysisOutput
): Promise<void> {
  try {
    logger.info('Writing original snapshot (write-once)', { evaluationId });

    const timestamp = new Date().toISOString();

    await docClient.send(
      new PutCommand({
        TableName: TABLE_NAME,
        Item: {
          PK: `EVALUATION#${evaluationId}`,
          SK: 'SNAPSHOT',
          evaluationId,
          originalOutput,
          createdAt: timestamp,
        },
        // Immutable: never clobber an existing snapshot. A duplicate async
        // delivery (idempotency path) hits this and is suppressed below.
        ConditionExpression: 'attribute_not_exists(SK)',
      })
    );

    logger.info('Original snapshot written', { evaluationId });
  } catch (error) {
    if (error instanceof ConditionalCheckFailedException) {
      // The snapshot already exists — it is immutable, so this is a
      // benign no-op, not an error. Keeps a duplicate delivery from
      // clobbering the as-generated output.
      logger.info('Original snapshot already exists; not overwritten', { evaluationId });
      return;
    }
    logger.error('Error writing original snapshot', { evaluationId, error });
    throw error;
  }
}

/**
 * Read the immutable original snapshot for an evaluation.
 *
 * Provided for later tasks/tests (diffing edits against the raw output,
 * exporting the audit trail). Returns null if no snapshot exists yet.
 *
 * @param evaluationId Unique evaluation identifier
 * @returns The raw AnalysisOutput preserved at assessment time, or null.
 */
export async function getOriginalSnapshot(
  evaluationId: string
): Promise<AnalysisOutput | null> {
  try {
    logger.info('Getting original snapshot', { evaluationId });

    const result = await docClient.send(
      new GetCommand({
        TableName: TABLE_NAME,
        Key: {
          PK: `EVALUATION#${evaluationId}`,
          SK: 'SNAPSHOT',
        },
      })
    );

    if (!result.Item) {
      logger.info('Original snapshot not found', { evaluationId });
      return null;
    }

    return result.Item.originalOutput as AnalysisOutput;
  } catch (error) {
    logger.error('Error getting original snapshot', { evaluationId, error });
    throw error;
  }
}

/**
 * Compliance verdict shown in the evaluation list view.
 */
export type ComplianceVerdict = 'PASS' | 'FAIL' | 'PARTIAL';

/**
 * Derive the list-view compliance verdict from an analysis result.
 *
 * Pure and exported so the verdict ladder is unit-testable without a
 * DynamoDB round-trip (#100).
 *
 * This is a thin adapter over the ONE canonical verdict rule in
 * `verdict.ts` (`computeCanonicalVerdict`) — the source of truth. The
 * ladder (no gaps -> approved; non-mitigatable critical/high -> not_approved;
 * else conditionally_approved) lives there and is shared with the published
 * validated-service document and the review layer's adjusted verdict, so
 * there is genuinely ONE rule expressed in two vocabularies. This function
 * only maps the canonical vocabulary to the legacy list vocabulary that
 * callers and the stored `complianceVerdict` field depend on:
 * - approved               -> PASS
 * - not_approved           -> FAIL (a true hard stop)
 * - conditionally_approved -> PARTIAL (fixable with config)
 *
 * `results.gaps` (GapFinding) is structurally assignable to
 * VerdictInputFinding (both carry `severity` + `isMitigatable`).
 */
export function computeComplianceVerdict(
  results: AnalysisOutput
): ComplianceVerdict {
  const canonical = computeCanonicalVerdict(results.gaps);
  switch (canonical) {
    case 'approved':
      return 'PASS';
    case 'not_approved':
      return 'FAIL';
    case 'conditionally_approved':
      return 'PARTIAL';
  }
}

/**
 * Save evaluation results to DynamoDB
 * @param evaluationId Unique evaluation identifier
 * @param results Analysis output from Bedrock
 */
export async function saveEvaluationResults(
  evaluationId: string,
  results: AnalysisOutput
): Promise<void> {
  try {
    logger.info('Saving evaluation results', { evaluationId });

    const timestamp = new Date().toISOString();

    // Save results record
    await docClient.send(
      new PutCommand({
        TableName: TABLE_NAME,
        Item: {
          PK: `EVALUATION#${evaluationId}`,
          SK: 'RESULTS',
          evaluationId,
          results,
          completedAt: timestamp,
        },
      })
    );

    // Compute compliance verdict for the list view
    const complianceVerdict = computeComplianceVerdict(results);

    // Update the metadata record with the verdict summary ONLY — do NOT
    // assert a terminal lifecycle state here.
    //
    // pace-review-and-adjudication task 4: this used to also write
    // `status = 'complete'`, and the caller (process-evaluation) then
    // immediately overwrote it with `pending_review`, leaving a confusing
    // transient 'complete' and a double status write. Results-persistence
    // and lifecycle-state are now separated: this function persists the
    // RESULTS item and the verdict-summary projection (verdict/gapCount/
    // strengthCount/criticalCount) that the list view reads; the CALLER
    // owns the lifecycle state and sets `reviewStatus = 'pending_review'`
    // via setReviewStatus. `completedAt`/`updatedAt` timestamps still move
    // here because they mark "assessment results produced".
    await sendWrite(
      new UpdateCommand({
        TableName: TABLE_NAME,
        Key: {
          PK: `EVALUATION#${evaluationId}`,
          SK: 'METADATA',
        },
        UpdateExpression:
          'SET #completedAt = :timestamp, #updatedAt = :timestamp, #verdict = :verdict, #gapCount = :gapCount, #strengthCount = :strengthCount, #criticalCount = :criticalCount',
        ExpressionAttributeNames: {
          '#completedAt': 'completedAt',
          '#updatedAt': 'updatedAt',
          '#verdict': 'complianceVerdict',
          '#gapCount': 'gapCount',
          '#strengthCount': 'strengthCount',
          '#criticalCount': 'criticalCount',
        },
        ExpressionAttributeValues: {
          ':timestamp': timestamp,
          ':verdict': complianceVerdict,
          ':gapCount': results.gaps.length,
          ':strengthCount': results.strengths.length,
          ':criticalCount': results.gaps.filter((g) => g.severity === 'critical').length,
        },
      })
    );

    logger.info('Evaluation results saved', { evaluationId });
  } catch (error) {
    logger.error('Error saving evaluation results', { evaluationId, error });
    throw error;
  }
}

/**
 * Persist the ADJUDICATED posture back onto an evaluation's RESULTS + METADATA
 * items on publish (pace-review-and-adjudication publish path).
 *
 * WHY THIS EXISTS (the write-back gap): `processApproval` builds an
 * `adjudicatedOutput` (remediated open gaps plus unremediated, counted
 * accepted-risk gaps, `remediationSteps`, and the carried-through phase-1
 * outputs) and publishes it to S3. This dedicated writer also stores the same
 * adjudicated posture in RESULTS so the Results page does not show the stale
 * pre-remediation assessment.
 *
 * DISTINCT FROM `saveEvaluationResults` on purpose: that function is the
 * ASSESS-TIME writer — it stamps the assessment-phase lifecycle timestamp
 * (`completedAt`) and is called when the AI results are first produced. This
 * writer is the PUBLISH-TIME writer: it refreshes the RESULTS body and the
 * verdict summary to the adjudicated posture WITHOUT re-asserting an
 * assessment-phase timestamp. It stamps its own `adjudicatedAt` so the
 * publish-time write is distinguishable, and deliberately does NOT touch
 * `status` or `reviewStatus` (owned by the lifecycle writers) or the SNAPSHOT
 * (the raw AI posture must stay immutable).
 *
 * SCOPE NOTE: adjudicated RESULTS contains every counted gap: `open` findings
 * with remediation and `risk_accepted` findings without remediation but with
 * decision metadata. N/A, compensating-control, and dismissed findings stay in
 * review/audit evidence rather than RESULTS. This keeps accepted unmet
 * requirements in the metadata verdict.
 *
 * The RESULTS PutCommand MIRRORS `saveEvaluationResults`'s item shape
 * (`{ PK, SK: 'RESULTS', evaluationId, results, ... }`) so get-evaluation-results
 * reads it unchanged (`result.Item.results`). The METADATA refresh goes through
 * the guarded `sendWrite`/UpdateCommand like every other writer.
 *
 * @param evaluationId Unique evaluation identifier
 * @param output       The adjudicated AnalysisOutput published to the KB.
 */
export async function saveAdjudicatedResults(
  evaluationId: string,
  output: AnalysisOutput
): Promise<void> {
  try {
    logger.info('Saving adjudicated results (publish write-back)', { evaluationId });

    const timestamp = new Date().toISOString();

    // Overwrite the RESULTS item with the adjudicated output. Mirror
    // saveEvaluationResults's RESULTS shape so get-evaluation-results reads
    // `result.Item.results` unchanged; stamp `adjudicatedAt` (NOT `completedAt`)
    // so this publish-time write does not masquerade as an assessment-time one.
    // Routed through the guarded `sendWrite` (a Put is never blocked) so the
    // whole writer is observable via the writeSeam recording stub in tests,
    // like the other writers in this module.
    await sendWrite(
      new PutCommand({
        TableName: TABLE_NAME,
        Item: {
          PK: `EVALUATION#${evaluationId}`,
          SK: 'RESULTS',
          evaluationId,
          results: output,
          adjudicatedAt: timestamp,
        },
      })
    );

    // Refresh the METADATA verdict SUMMARY to the ADJUDICATED posture so the
    // dashboard "Validated Services" card badge reflects the adjusted verdict
    // (previously it showed the raw assessment verdict — a known gap). Uses the
    // ONE canonical ladder via computeComplianceVerdict(output). Deliberately
    // does NOT touch `status` or `reviewStatus` (owned by the lifecycle writers)
    // and never touches SNAPSHOT (raw stays immutable). Guarded UpdateCommand,
    // like every other writer in this module.
    const complianceVerdict = computeComplianceVerdict(output);

    await sendWrite(
      new UpdateCommand({
        TableName: TABLE_NAME,
        Key: {
          PK: `EVALUATION#${evaluationId}`,
          SK: 'METADATA',
        },
        UpdateExpression:
          'SET #updatedAt = :timestamp, #verdict = :verdict, #gapCount = :gapCount, #strengthCount = :strengthCount, #criticalCount = :criticalCount',
        ExpressionAttributeNames: {
          '#updatedAt': 'updatedAt',
          '#verdict': 'complianceVerdict',
          '#gapCount': 'gapCount',
          '#strengthCount': 'strengthCount',
          '#criticalCount': 'criticalCount',
        },
        ExpressionAttributeValues: {
          ':timestamp': timestamp,
          ':verdict': complianceVerdict,
          ':gapCount': output.gaps.length,
          ':strengthCount': output.strengths.length,
          ':criticalCount': output.gaps.filter((g) => g.severity === 'critical').length,
        },
      })
    );

    logger.info('Adjudicated results saved', { evaluationId, complianceVerdict });
  } catch (error) {
    logger.error('Error saving adjudicated results', { evaluationId, error });
    throw error;
  }
}

/**
 * Get evaluation status
 * @param evaluationId Unique evaluation identifier
 * @returns Evaluation status metadata or null if not found
 */
export async function getEvaluationStatus(evaluationId: string): Promise<{
  status: string;
  currentStage: string;
  serviceName: string;
  createdAt: string;
  userId: string;
} | null> {
  try {
    logger.info('Getting evaluation status', { evaluationId });

    const result = await docClient.send(
      new GetCommand({
        TableName: TABLE_NAME,
        Key: {
          PK: `EVALUATION#${evaluationId}`,
          SK: 'METADATA',
        },
      })
    );

    if (!result.Item) {
      logger.info('Evaluation not found', { evaluationId });
      return null;
    }

    return {
      status: result.Item.status,
      currentStage: result.Item.currentStage,
      serviceName: result.Item.serviceName,
      createdAt: result.Item.createdAt,
      userId: result.Item.userId,
    };
  } catch (error) {
    logger.error('Error getting evaluation status', { evaluationId, error });
    throw error;
  }
}

/**
 * Get evaluation results
 * @param evaluationId Unique evaluation identifier
 * @returns Evaluation results or null if not found
 */
export async function getEvaluationResults(
  evaluationId: string
): Promise<AnalysisOutput | null> {
  try {
    logger.info('Getting evaluation results', { evaluationId });

    const result = await docClient.send(
      new GetCommand({
        TableName: TABLE_NAME,
        Key: {
          PK: `EVALUATION#${evaluationId}`,
          SK: 'RESULTS',
        },
      })
    );

    if (!result.Item) {
      logger.info('Evaluation results not found', { evaluationId });
      return null;
    }

    return result.Item.results as AnalysisOutput;
  } catch (error) {
    logger.error('Error getting evaluation results', { evaluationId, error });
    throw error;
  }
}

/**
 * List all policy documents
 * @returns Array of policy metadata
 */
export async function listPolicies(): Promise<
  Array<{
    id: string;
    name: string;
    framework: string;
    s3Key: string;
    createdAt: string;
  }>
> {
  try {
    logger.info('Listing all policies');

    const result = await docClient.send(
      new QueryCommand({
        TableName: TABLE_NAME,
        IndexName: 'GSI1',
        KeyConditionExpression: 'GSI1PK = :pk AND begins_with(GSI1SK, :sk)',
        ExpressionAttributeValues: {
          ':pk': 'POLICY',
          ':sk': 'META#',
        },
      })
    );

    const policies = (result.Items || []).map((item) => ({
      id: item.id,
      name: item.name,
      framework: item.frameworkType || item.framework || 'unknown',
      s3Key: item.s3Key,
      createdAt: item.createdAt || item.uploadDate,
    }));

    logger.info('Policies listed', { count: policies.length });
    return policies;
  } catch (error) {
    logger.error('Error listing policies', { error });
    throw error;
  }
}

/**
 * One row of the evaluation list view.
 *
 * Mirrors exactly what mapEvaluationListItems returns. The four summary
 * fields are written by saveEvaluationResults, so they are absent until
 * an evaluation completes — hence optional (#98: the previous inline
 * return type declared only the first eight fields and silently dropped
 * the verdict summary from the public contract even though the mapper
 * returned it).
 */
export interface EvaluationListItem {
  id: string;
  userId: string;
  serviceName: string;
  status: string;
  currentStage?: string;
  policyIds: string[];
  createdAt: string;
  completedAt?: string;
  complianceVerdict?: ComplianceVerdict;
  gapCount?: number;
  strengthCount?: number;
  criticalCount?: number;
  reviewStatus?: ReviewStatus;
}

/**
 * Map raw DynamoDB metadata items to list rows, newest first.
 *
 * Pure and exported so the projection and the descending sort are
 * unit-testable without a DynamoDB round-trip (#100).
 *
 * Applies NO userId filter — see listEvaluations for why.
 */
export function mapEvaluationListItems(
  items: Array<Record<string, any>>
): EvaluationListItem[] {
  return items
    .map((item) => ({
      id: item.evaluationId,
      userId: item.userId,
      serviceName: item.serviceName,
      status: item.status,
      currentStage: item.currentStage,
      policyIds: item.policyIds,
      createdAt: item.createdAt,
      completedAt: item.completedAt,
      complianceVerdict: item.complianceVerdict,
      gapCount: item.gapCount,
      strengthCount: item.strengthCount,
      criticalCount: item.criticalCount,
      reviewStatus: item.reviewStatus,
    }))
    .sort(
      (a, b) =>
        new Date(b.createdAt).getTime() - new Date(a.createdAt).getTime()
    );
}

/**
 * List every evaluation in the shared compliance workspace.
 *
 * NOT scoped to one user, by design (#117): all authenticated users see
 * all evaluations. Each row carries its `userId` so the audit trail of
 * who ran the evaluation is preserved in the list view.
 *
 * @param userId User ID from Cognito JWT — used only for the audit log
 *   line below, NOT as a filter. Do not add filtering here without
 *   revisiting the #117 shared-workspace decision.
 * @returns Array of evaluation metadata sorted by createdAt descending
 */
export async function listEvaluations(
  userId: string
): Promise<EvaluationListItem[]> {
  try {
    // userId is logged for the access audit trail only; the query below
    // is intentionally unfiltered.
    logger.info('Listing all evaluations (shared workspace)', {
      requestedBy: userId,
    });

    const result = await docClient.send(
      new QueryCommand({
        TableName: TABLE_NAME,
        IndexName: 'GSI1',
        KeyConditionExpression: 'GSI1PK = :pk AND begins_with(GSI1SK, :sk)',
        ExpressionAttributeValues: {
          ':pk': 'EVALUATION',
          ':sk': 'META#',
        },
      })
    );

    const evaluations = mapEvaluationListItems(result.Items || []);

    logger.info('Evaluations listed', {
      requestedBy: userId,
      count: evaluations.length,
    });
    return evaluations;
  } catch (error) {
    logger.error('Error listing evaluations', { requestedBy: userId, error });
    throw error;
  }
}

/**
 * List audit trail entries
 * @returns Array of audit entries sorted by timestamp descending (limit 100)
 */
export async function listAuditEntries(): Promise<
  Array<{
    id: string;
    userId: string;
    action: string;
    timestamp: string;
    serviceName?: string;
    evaluationId?: string;
    policyDocumentsUsed?: string[];
    resultSummary?: string;
  }>
> {
  try {
    logger.info('Listing audit entries');

    const result = await docClient.send(
      new QueryCommand({
        TableName: TABLE_NAME,
        IndexName: 'GSI1',
        KeyConditionExpression: 'GSI1PK = :pk AND begins_with(GSI1SK, :sk)',
        ExpressionAttributeValues: {
          ':pk': 'AUDIT',
          ':sk': 'META#',
        },
        Limit: 100,
        ScanIndexForward: false, // Descending order by sort key (timestamp)
      })
    );

    const entries = (result.Items || []).map((item) => ({
      id: item.PK, // AUDIT#timestamp serves as unique ID
      userId: item.userId,
      action: item.action,
      timestamp: item.timestamp,
      serviceName: item.serviceName,
      evaluationId: item.evaluationId,
      policyDocumentsUsed: item.policyDocumentsUsed,
      resultSummary: item.resultSummary,
    }));

    logger.info('Audit entries listed', { count: entries.length });
    return entries;
  } catch (error) {
    logger.error('Error listing audit entries', { error });
    throw error;
  }
}

/**
 * Delete an evaluation and its results from DynamoDB
 * @param evaluationId Unique evaluation identifier
 */
export async function deleteEvaluation(evaluationId: string): Promise<void> {
  try {
    logger.info('Deleting evaluation', { evaluationId });

    // NOTE (task 8.3): deleteEvaluation removes ONLY the mutable METADATA and
    // RESULTS items. It deliberately does NOT delete the evaluation's SNAPSHOT
    // or its AUDITEVENT#… items — those are immutable audit records and are
    // meant to survive an evaluation delete (and the guarded write path would
    // refuse to delete them anyway). Their SKs are NOT immutable, so both
    // deletes below pass the `sendWrite` guard and work as before.
    await Promise.all([
      sendWrite(
        new DeleteCommand({
          TableName: TABLE_NAME,
          Key: {
            PK: `EVALUATION#${evaluationId}`,
            SK: 'METADATA',
          },
        })
      ),
      sendWrite(
        new DeleteCommand({
          TableName: TABLE_NAME,
          Key: {
            PK: `EVALUATION#${evaluationId}`,
            SK: 'RESULTS',
          },
        })
      ),
    ]);

    logger.info('Evaluation deleted', { evaluationId });
  } catch (error) {
    logger.error('Error deleting evaluation', { evaluationId, error });
    throw error;
  }
}

/**
 * Record audit trail entry
 * @param userId User ID from Cognito JWT
 * @param action Action performed
 * @param details Action details
 */
export async function recordAuditEntry(
  userId: string,
  action: string,
  details: {
    serviceName?: string;
    evaluationId?: string;
    policyDocumentsUsed?: string[];
    resultSummary?: string;
  }
): Promise<void> {
  try {
    logger.info('Recording audit entry', { userId, action });

    const timestamp = new Date().toISOString();

    await docClient.send(
      new PutCommand({
        TableName: TABLE_NAME,
        Item: {
          PK: `AUDIT#${timestamp}`,
          SK: userId,
          GSI1PK: 'AUDIT',
          GSI1SK: `META#${timestamp}`,
          userId,
          action,
          timestamp,
          ...details,
        },
      })
    );

    logger.info('Audit entry recorded', { userId, action });
  } catch (error) {
    logger.error('Error recording audit entry', { userId, action, error });
    throw error;
  }
}

// ---------------------------------------------------------------------
// Per-finding dispositions (pace-review-and-adjudication task 5.1,
// Req 3.3 / 7.2 / 7.3)
// ---------------------------------------------------------------------

/**
 * Derive the DynamoDB sort key for a finding's disposition item.
 *
 * The design's Data Models section keys per-finding dispositions as
 * `DISPOSITION#{findingId}` under `PK: EVALUATION#{id}`. Extracted as a pure
 * helper so the key convention has a single source of truth and is
 * unit-testable without a table (the `findingId` is the STABLE id from
 * `finding-id.ts` — a disposition binds to a finding, not to an array
 * position, Req 3.3).
 */
export function dispositionSortKey(findingId: string): string {
  return `DISPOSITION#${findingId}`;
}

/**
 * Prefix used to query all disposition items under one evaluation.
 */
const DISPOSITION_SK_PREFIX = 'DISPOSITION#';

/**
 * Write (or overwrite) the disposition for a single finding.
 *
 * Item shape (design Data Models — the `DISPOSITION#{findingId}` item):
 *   PK: EVALUATION#{evaluationId}
 *   SK: DISPOSITION#{findingId}
 *   ... plus the validated disposition fields, findingId, evaluationId,
 *       and an updatedAt timestamp.
 *
 * UPDATABLE, not write-once: a disposition is the CURRENT adjudicated state,
 * and a reviewer can legitimately change a decision — so this deliberately
 * overwrites any prior disposition for the finding. (The append-only /
 * immutable records are the SNAPSHOT and, in task 8, the AUDITEVENT log —
 * the before/after of a disposition change is recorded THERE, not by making
 * this record immutable. That audit event log is NOT this task.)
 *
 * The disposition is validated against `DispositionSchema` BEFORE any
 * DynamoDB call — including the "justification required unless open"
 * refinement — so a schema-invalid disposition can never be persisted. This
 * mirrors the credential-free reject-before-round-trip path of
 * `setReviewStatus`.
 *
 * TRUST NOTE: `disposition.decidedBy` is set server-side from the verified
 * JWT claims by the action layer (tasks 5.2+/7); this function stores what it
 * is given and does not itself establish that trust — a client value must
 * never reach it unverified.
 *
 * @param evaluationId Unique evaluation identifier
 * @param findingId    Stable finding id (from `finding-id.ts`)
 * @param disposition  The disposition record to persist
 */
export async function putDisposition(
  evaluationId: string,
  findingId: string,
  disposition: Disposition
): Promise<void> {
  // Validate BEFORE any DynamoDB call — never persist an invalid disposition.
  // `.parse` also applies the schema defaults (followUp/editedFromOriginal)
  // and the "justification required unless open" refinement.
  const parsed = DispositionSchema.parse(disposition);

  try {
    logger.info('Putting disposition', { evaluationId, findingId, state: parsed.state });

    const timestamp = new Date().toISOString();

    await docClient.send(
      new PutCommand({
        TableName: TABLE_NAME,
        Item: {
          PK: `EVALUATION#${evaluationId}`,
          SK: dispositionSortKey(findingId),
          evaluationId,
          findingId,
          ...parsed,
          updatedAt: timestamp,
        },
      })
    );

    logger.info('Disposition put', { evaluationId, findingId, state: parsed.state });
  } catch (error) {
    logger.error('Error putting disposition', { evaluationId, findingId, error });
    throw error;
  }
}

/**
 * Atomically persist a finding mutation and its immutable audit event.
 * The prior decision timestamp is an optimistic concurrency token, and the
 * transaction verifies that the review is still mutable. An edit can include
 * its replacement RESULTS document in the same transaction.
 */
export async function commitFindingMutation(
  evaluationId: string,
  findingId: string,
  disposition: Disposition,
  priorDecidedAt: string | undefined,
  auditInput: AuditEventInput,
  updatedResults?: AnalysisOutput
): Promise<AuditEvent> {
  const parsed = DispositionSchema.parse(disposition);
  const event = buildAuditEvent(auditInput);
  const now = new Date().toISOString();
  const dispositionCondition = priorDecidedAt
    ? '#decidedAt = :priorDecidedAt'
    : 'attribute_not_exists(SK)';

  const transactItems: ConstructorParameters<typeof TransactWriteCommand>[0]['TransactItems'] = [
    {
      ConditionCheck: {
        TableName: TABLE_NAME,
        Key: { PK: `EVALUATION#${evaluationId}`, SK: 'METADATA' },
        ConditionExpression:
          '#reviewStatus = :pendingReview OR #reviewStatus = :inReview',
        ExpressionAttributeNames: { '#reviewStatus': 'reviewStatus' },
        ExpressionAttributeValues: {
          ':pendingReview': 'pending_review',
          ':inReview': 'in_review',
        },
      },
    },
    {
      Put: {
        TableName: TABLE_NAME,
        Item: {
          PK: `EVALUATION#${evaluationId}`,
          SK: dispositionSortKey(findingId),
          evaluationId,
          findingId,
          ...parsed,
          updatedAt: now,
        },
        ConditionExpression: dispositionCondition,
        ...(priorDecidedAt
          ? {
              ExpressionAttributeNames: { '#decidedAt': 'decidedAt' },
              ExpressionAttributeValues: {
                ':priorDecidedAt': priorDecidedAt,
              },
            }
          : {}),
      },
    },
    {
      Put: {
        TableName: TABLE_NAME,
        Item: {
          PK: `EVALUATION#${evaluationId}`,
          SK: `${AUDIT_EVENT_SK_PREFIX}${event.timestamp}#${event.eventId}`,
          evaluationId,
          ...event,
        },
        ConditionExpression: 'attribute_not_exists(SK)',
      },
    },
  ];

  if (updatedResults) {
    transactItems.splice(2, 0, {
      Put: {
        TableName: TABLE_NAME,
        Item: {
          PK: `EVALUATION#${evaluationId}`,
          SK: 'RESULTS',
          evaluationId,
          results: updatedResults,
          completedAt: now,
        },
      },
    });
  }

  await docClient.send(new TransactWriteCommand({ TransactItems: transactItems }));
  return event;
}

/**
 * Read the disposition for a single finding under an evaluation.
 *
 * Returns the stored `Disposition` (validated on write), or null if the
 * finding has no disposition yet. Task 5.2+ read/write individual
 * dispositions through this.
 *
 * @param evaluationId Unique evaluation identifier
 * @param findingId    Stable finding id
 * @returns The disposition, or null if none exists.
 */
export async function getDisposition(
  evaluationId: string,
  findingId: string
): Promise<Disposition | null> {
  try {
    logger.info('Getting disposition', { evaluationId, findingId });

    const result = await docClient.send(
      new GetCommand({
        TableName: TABLE_NAME,
        Key: {
          PK: `EVALUATION#${evaluationId}`,
          SK: dispositionSortKey(findingId),
        },
      })
    );

    if (!result.Item) {
      logger.info('Disposition not found', { evaluationId, findingId });
      return null;
    }

    return extractDisposition(result.Item);
  } catch (error) {
    logger.error('Error getting disposition', { evaluationId, findingId, error });
    throw error;
  }
}

/**
 * A stored disposition paired with the finding id it binds to.
 *
 * `listDispositions` returns these so task 6 can pair each disposition with
 * its finding by id to compute the adjusted verdict without re-parsing SKs.
 */
export interface DispositionRecord {
  findingId: string;
  disposition: Disposition;
}

/**
 * List every disposition under an evaluation.
 *
 * Queries `PK = EVALUATION#{id}` with `begins_with(SK, 'DISPOSITION#')`, so
 * it returns only the disposition items — not the METADATA/RESULTS/SNAPSHOT
 * items sharing the partition. Task 6 pairs these with the findings (by
 * `findingId`) to compute the per-framework adjusted verdict; the review UI
 * (task 9) renders them.
 *
 * @param evaluationId Unique evaluation identifier
 * @returns Array of `{ findingId, disposition }`, one per adjudicated finding.
 */
export async function listDispositions(
  evaluationId: string
): Promise<DispositionRecord[]> {
  try {
    logger.info('Listing dispositions', { evaluationId });

    const records: DispositionRecord[] = [];
    let exclusiveStartKey: Record<string, unknown> | undefined;
    do {
      const result = await docClient.send(
        new QueryCommand({
          TableName: TABLE_NAME,
          KeyConditionExpression: 'PK = :pk AND begins_with(SK, :sk)',
          ExpressionAttributeValues: {
            ':pk': `EVALUATION#${evaluationId}`,
            ':sk': DISPOSITION_SK_PREFIX,
          },
          ExclusiveStartKey: exclusiveStartKey,
        })
      );
      records.push(
        ...(result.Items || []).map((item) => ({
          findingId: item.findingId as string,
          disposition: extractDisposition(item),
        }))
      );
      if (records.length > 10_000) {
        throw new Error('Disposition query exceeded the safety limit');
      }
      exclusiveStartKey = result.LastEvaluatedKey;
    } while (exclusiveStartKey);

    logger.info('Dispositions listed', { evaluationId, count: records.length });
    return records;
  } catch (error) {
    logger.error('Error listing dispositions', { evaluationId, error });
    throw error;
  }
}

/**
 * Project a stored DynamoDB item back to a `Disposition`, dropping the
 * table-only key/binding fields (PK/SK/evaluationId/findingId/updatedAt).
 *
 * Pure and exported so the projection is unit-testable without a round-trip.
 */
export function extractDisposition(item: Record<string, any>): Disposition {
  return {
    state: item.state,
    justification: item.justification,
    originalValue: item.originalValue,
    authorityRef: item.authorityRef,
    expiry: item.expiry,
    decidedBy: item.decidedBy,
    decidedAt: item.decidedAt,
    followUp: item.followUp,
    editedFromOriginal: item.editedFromOriginal,
  };
}

// ---------------------------------------------------------------------
// Review session record (pace-review-and-adjudication task 7.1,
// Req 6.1 / 7.1)
// ---------------------------------------------------------------------

/**
 * The session-level review record for one evaluation.
 *
 * Item shape (design Data Models — the `REVIEW` item):
 *   PK: EVALUATION#{evaluationId}
 *   SK: REVIEW
 *
 * The design's ER diagram models this item with reviewer / approver /
 * overallNote / startedAt / approvedAt fields. Task 7.1 only needs the
 * APPROVER attribution (`approver` + `approvedAt`) written on approval; the
 * remaining session fields (reviewer, startedAt, overallNote) are populated
 * by tasks 5/7.2–7.4/8.1 and are optional here so a partial write does not
 * clobber a field another action owns. This is a MINIMAL writer, deliberately
 * additive: it updates only the approval fields and leaves any other REVIEW
 * attributes untouched (task 8.1 builds out the full session-layer capture).
 *
 * TRUST NOTE: `approver` is the VERIFIED JWT `sub`, set server-side by the
 * approval action layer (`lib/approval.ts`) — never a client-supplied body
 * field. This function stores what it is given; the action layer establishes
 * the trust.
 */
export interface ReviewSession {
  reviewer?: string;
  approver?: string;
  overallNote?: string;
  startedAt?: string;
  approvedAt?: string;
  // --- Send Back (task 7.2, Req 6.2 / 6.5) ---------------------------
  // Who sent the evaluation back for a fresh assessment, when, and why.
  // Recorded ONTO the retained REVIEW session — send back is DISTINCT from
  // delete: nothing is removed, only these attribution fields are added and
  // the lifecycle moves to `rejected`.
  sentBackBy?: string;
  sentBackAt?: string;
  sendBackReason?: string;
  // --- Override verdict (task 7.3, Req 6.3) --------------------------
  // An explicit headline verdict recorded ALONGSIDE — never overwriting —
  // the raw and adjusted verdicts. `overrideRaw`/`overrideAdjusted` snapshot
  // the raw + adjusted per-framework matrices AT override time so both remain
  // recorded underneath the override headline. Override does NOT publish.
  overrideVerdict?: string;
  overrideJustification?: string;
  overriddenBy?: string;
  overriddenAt?: string;
  overrideRaw?: Record<string, string>;
  overrideAdjusted?: Record<string, string>;
  // --- Review notes (task 7.4, Req 6.4) ------------------------------
  // Session-level documentation with NO verdict/finding effect. Appended as a
  // list so multiple notes accumulate; each carries its author + timestamp.
  notes?: ReviewNote[];
  // --- Terminal posture (task 8.1, Req 7.4 / 7.5) --------------------
  // Snapshotted at a terminal review state (approve → published, send back →
  // rejected) so BOTH the AI's raw position and the organization's adjusted
  // position stay recoverable from the session record. `terminalRaw` /
  // `terminalAdjusted` are per-framework verdict matrices; they never overwrite
  // the live raw/adjusted or the override's own raw/adjusted.
  terminalState?: 'published' | 'rejected';
  terminalRaw?: Record<string, string>;
  terminalAdjusted?: Record<string, string>;
  terminalAt?: string;
}

/**
 * One session-level review note (task 7.4, Req 6.4).
 *
 * Pure documentation attached to the REVIEW session — it changes no finding,
 * disposition, verdict, or lifecycle state. `author` is the VERIFIED JWT `sub`
 * set server-side by the action layer, never a client body field.
 */
export interface ReviewNote {
  note: string;
  author: string;
  at: string;
}

/**
 * Record the approver identity + approval timestamp on the REVIEW session
 * item (Req 6.1 / 7.1).
 *
 * Uses an UpdateCommand (not a Put) so it sets ONLY `approver` / `approvedAt`
 * and does not overwrite any other REVIEW-session field a sibling action owns
 * (e.g. a `reviewer` or `overallNote` written elsewhere). The item is created
 * on first write if it does not yet exist (Update is an upsert).
 *
 * @param evaluationId Unique evaluation identifier
 * @param approver     The VERIFIED JWT `sub` of the approver (server-side)
 * @param approvedAt   ISO-8601 approval timestamp
 */
export async function writeReviewApproval(
  evaluationId: string,
  approver: string,
  approvedAt: string
): Promise<void> {
  try {
    logger.info('Writing review approval', { evaluationId, approver });

    await sendWrite(
      new UpdateCommand({
        TableName: TABLE_NAME,
        Key: {
          PK: `EVALUATION#${evaluationId}`,
          SK: 'REVIEW',
        },
        UpdateExpression:
          'SET #approver = :approver, #approvedAt = :approvedAt, #updatedAt = :updatedAt',
        ExpressionAttributeNames: {
          '#approver': 'approver',
          '#approvedAt': 'approvedAt',
          '#updatedAt': 'updatedAt',
        },
        ExpressionAttributeValues: {
          ':approver': approver,
          ':approvedAt': approvedAt,
          ':updatedAt': approvedAt,
        },
      })
    );

    logger.info('Review approval written', { evaluationId, approver });
  } catch (error) {
    logger.error('Error writing review approval', { evaluationId, approver, error });
    throw error;
  }
}

/**
 * Read the REVIEW session record for an evaluation, or null if none exists.
 *
 * Provided for the approval action layer and its tests (and later task 8.5's
 * audit-trail export). Returns only the modeled session fields.
 *
 * @param evaluationId Unique evaluation identifier
 */
export async function getReviewSession(
  evaluationId: string
): Promise<ReviewSession | null> {
  try {
    logger.info('Getting review session', { evaluationId });

    const result = await docClient.send(
      new GetCommand({
        TableName: TABLE_NAME,
        Key: {
          PK: `EVALUATION#${evaluationId}`,
          SK: 'REVIEW',
        },
      })
    );

    if (!result.Item) {
      return null;
    }

    return {
      reviewer: result.Item.reviewer,
      approver: result.Item.approver,
      overallNote: result.Item.overallNote,
      startedAt: result.Item.startedAt,
      approvedAt: result.Item.approvedAt,
      sentBackBy: result.Item.sentBackBy,
      sentBackAt: result.Item.sentBackAt,
      sendBackReason: result.Item.sendBackReason,
      overrideVerdict: result.Item.overrideVerdict,
      overrideJustification: result.Item.overrideJustification,
      overriddenBy: result.Item.overriddenBy,
      overriddenAt: result.Item.overriddenAt,
      overrideRaw: result.Item.overrideRaw,
      overrideAdjusted: result.Item.overrideAdjusted,
      notes: (result.Item.notes as ReviewNote[]) ?? undefined,
      terminalState: result.Item.terminalState,
      terminalRaw: result.Item.terminalRaw,
      terminalAdjusted: result.Item.terminalAdjusted,
      terminalAt: result.Item.terminalAt,
    };
  } catch (error) {
    logger.error('Error getting review session', { evaluationId, error });
    throw error;
  }
}

// ---------------------------------------------------------------------
// Send Back / Override / Review-note writers
// (pace-review-and-adjudication tasks 7.2 / 7.3 / 7.4,
//  Req 6.2 / 6.3 / 6.4 / 6.5)
// ---------------------------------------------------------------------
//
// Each is an additive UpdateCommand on the REVIEW session item (SK: REVIEW),
// touching ONLY its own attributes so a sibling action's fields (approver,
// dispositions, other notes) are never clobbered — mirroring
// `writeReviewApproval`. None of these publish, and none delete anything: send
// back only records attribution (the lifecycle move to `rejected` is a
// separate `setReviewStatus` call in the action layer); override records a
// headline alongside the preserved raw/adjusted; a note only appends.
//
// TRUST NOTE: the actor arguments (`sentBackBy`, `overriddenBy`, note
// `author`) are the VERIFIED JWT `sub`, established server-side by the action
// layer — never a client-supplied body field. These writers store what they
// are given.

/**
 * Record the send-back attribution on the REVIEW session (task 7.2, Req
 * 6.2 / 6.5). Additive: sets only `sentBackBy` / `sentBackAt` / (optional)
 * `sendBackReason`. Does NOT change the lifecycle state (the caller sets
 * `reviewStatus = 'rejected'`) and does NOT delete anything — the record and
 * its history are retained.
 */
export async function writeSendBack(
  evaluationId: string,
  sentBackBy: string,
  sentBackAt: string,
  reason?: string
): Promise<void> {
  try {
    logger.info('Writing send-back', { evaluationId, sentBackBy });

    const names: Record<string, string> = {
      '#sentBackBy': 'sentBackBy',
      '#sentBackAt': 'sentBackAt',
      '#updatedAt': 'updatedAt',
    };
    const values: Record<string, unknown> = {
      ':sentBackBy': sentBackBy,
      ':sentBackAt': sentBackAt,
      ':updatedAt': sentBackAt,
    };
    let setExpr =
      'SET #sentBackBy = :sentBackBy, #sentBackAt = :sentBackAt, #updatedAt = :updatedAt';
    if (reason !== undefined) {
      names['#sendBackReason'] = 'sendBackReason';
      values[':sendBackReason'] = reason;
      setExpr += ', #sendBackReason = :sendBackReason';
    }

    await sendWrite(
      new UpdateCommand({
        TableName: TABLE_NAME,
        Key: {
          PK: `EVALUATION#${evaluationId}`,
          SK: 'REVIEW',
        },
        UpdateExpression: setExpr,
        ExpressionAttributeNames: names,
        ExpressionAttributeValues: values,
      })
    );

    logger.info('Send-back written', { evaluationId, sentBackBy });
  } catch (error) {
    logger.error('Error writing send-back', { evaluationId, sentBackBy, error });
    throw error;
  }
}

/**
 * Record an override headline on the REVIEW session (task 7.3, Req 6.3).
 *
 * Additive: sets the override verdict + justification + attribution AND
 * snapshots the raw and adjusted matrices ALONGSIDE it. The override is an
 * ADDITIONAL recorded headline — it never overwrites the raw/adjusted verdicts
 * (they are stored here under their own attributes) and never touches the
 * RESULTS gaps or the SNAPSHOT. Does NOT publish and does NOT change
 * `reviewStatus`.
 */
export async function writeOverrideVerdict(
  evaluationId: string,
  override: {
    verdict: string;
    justification: string;
    overriddenBy: string;
    overriddenAt: string;
    raw: Record<string, string>;
    adjusted: Record<string, string>;
  }
): Promise<void> {
  try {
    logger.info('Writing override verdict', {
      evaluationId,
      verdict: override.verdict,
      overriddenBy: override.overriddenBy,
    });

    await sendWrite(
      new UpdateCommand({
        TableName: TABLE_NAME,
        Key: {
          PK: `EVALUATION#${evaluationId}`,
          SK: 'REVIEW',
        },
        UpdateExpression:
          'SET #ov = :ov, #oj = :oj, #ob = :ob, #oa = :oa, #oraw = :oraw, #oadj = :oadj, #updatedAt = :updatedAt',
        ExpressionAttributeNames: {
          '#ov': 'overrideVerdict',
          '#oj': 'overrideJustification',
          '#ob': 'overriddenBy',
          '#oa': 'overriddenAt',
          '#oraw': 'overrideRaw',
          '#oadj': 'overrideAdjusted',
          '#updatedAt': 'updatedAt',
        },
        ExpressionAttributeValues: {
          ':ov': override.verdict,
          ':oj': override.justification,
          ':ob': override.overriddenBy,
          ':oa': override.overriddenAt,
          ':oraw': override.raw,
          ':oadj': override.adjusted,
          ':updatedAt': override.overriddenAt,
        },
      })
    );

    logger.info('Override verdict written', { evaluationId });
  } catch (error) {
    logger.error('Error writing override verdict', { evaluationId, error });
    throw error;
  }
}

/**
 * Append a session-level review note (task 7.4, Req 6.4).
 *
 * Uses `list_append` to append to the `notes` list, seeding it with an empty
 * list via `if_not_exists` so the first note creates the list. Touches ONLY
 * `notes` (and `updatedAt`) — no finding, disposition, verdict, or lifecycle
 * state changes. `author` is the verified JWT `sub` (server-side).
 */
export async function appendReviewNote(
  evaluationId: string,
  note: ReviewNote
): Promise<void> {
  try {
    logger.info('Appending review note', { evaluationId, author: note.author });

    await sendWrite(
      new UpdateCommand({
        TableName: TABLE_NAME,
        Key: {
          PK: `EVALUATION#${evaluationId}`,
          SK: 'REVIEW',
        },
        UpdateExpression:
          'SET #notes = list_append(if_not_exists(#notes, :empty), :note), #updatedAt = :updatedAt',
        ExpressionAttributeNames: {
          '#notes': 'notes',
          '#updatedAt': 'updatedAt',
        },
        ExpressionAttributeValues: {
          ':note': [note],
          ':empty': [] as ReviewNote[],
          ':updatedAt': note.at,
        },
      })
    );

    logger.info('Review note appended', { evaluationId });
  } catch (error) {
    logger.error('Error appending review note', { evaluationId, error });
    throw error;
  }
}

function auditEventPut(evaluationId: string, event: AuditEvent) {
  return {
    Put: {
      TableName: TABLE_NAME,
      Item: {
        PK: `EVALUATION#${evaluationId}`,
        SK: `${AUDIT_EVENT_SK_PREFIX}${event.timestamp}#${event.eventId}`,
        evaluationId,
        ...event,
      },
      ConditionExpression: 'attribute_not_exists(SK)',
    },
  };
}

/** Atomically record send-back state, terminal posture, and audit evidence. */
export async function commitSendBackAction(
  evaluationId: string,
  sentBackBy: string,
  sentBackAt: string,
  reason: string | undefined,
  raw: Record<string, string>,
  adjusted: Record<string, string>
): Promise<void> {
  const event = buildAuditEvent({
    timestamp: sentBackAt,
    actor: sentBackBy,
    action: 'send_back',
    findingId: null,
    afterValue: { reviewStatus: 'rejected', raw, adjusted },
    justification: reason,
  });
  const names: Record<string, string> = {
    '#sentBackBy': 'sentBackBy',
    '#sentBackAt': 'sentBackAt',
    '#terminalState': 'terminalState',
    '#terminalRaw': 'terminalRaw',
    '#terminalAdjusted': 'terminalAdjusted',
    '#terminalAt': 'terminalAt',
    '#updatedAt': 'updatedAt',
  };
  const values: Record<string, unknown> = {
    ':sentBackBy': sentBackBy,
    ':sentBackAt': sentBackAt,
    ':terminalState': 'rejected',
    ':terminalRaw': raw,
    ':terminalAdjusted': adjusted,
    ':terminalAt': sentBackAt,
    ':updatedAt': sentBackAt,
  };
  let update =
    'SET #sentBackBy = :sentBackBy, #sentBackAt = :sentBackAt, ' +
    '#terminalState = :terminalState, #terminalRaw = :terminalRaw, ' +
    '#terminalAdjusted = :terminalAdjusted, #terminalAt = :terminalAt, ' +
    '#updatedAt = :updatedAt';
  if (reason !== undefined) {
    names['#sendBackReason'] = 'sendBackReason';
    values[':sendBackReason'] = reason;
    update += ', #sendBackReason = :sendBackReason';
  }

  await docClient.send(new TransactWriteCommand({
    TransactItems: [
      {
        Update: {
          TableName: TABLE_NAME,
          Key: { PK: `EVALUATION#${evaluationId}`, SK: 'METADATA' },
          UpdateExpression:
            'SET #reviewStatus = :rejected, #updatedAt = :updatedAt',
          ConditionExpression:
            '#reviewStatus = :pendingReview OR #reviewStatus = :inReview',
          ExpressionAttributeNames: {
            '#reviewStatus': 'reviewStatus',
            '#updatedAt': 'updatedAt',
          },
          ExpressionAttributeValues: {
            ':rejected': 'rejected',
            ':pendingReview': 'pending_review',
            ':inReview': 'in_review',
            ':updatedAt': sentBackAt,
          },
        },
      },
      {
        Update: {
          TableName: TABLE_NAME,
          Key: { PK: `EVALUATION#${evaluationId}`, SK: 'REVIEW' },
          UpdateExpression: update,
          ExpressionAttributeNames: names,
          ExpressionAttributeValues: values,
        },
      },
      auditEventPut(evaluationId, event),
    ],
  }));
}

/** Atomically record an override and its immutable audit event. */
export async function commitOverrideAction(
  evaluationId: string,
  override: {
    verdict: string;
    justification: string;
    overriddenBy: string;
    overriddenAt: string;
    raw: Record<string, string>;
    adjusted: Record<string, string>;
  }
): Promise<void> {
  const event = buildAuditEvent({
    timestamp: override.overriddenAt,
    actor: override.overriddenBy,
    action: 'override',
    findingId: null,
    beforeValue: { raw: override.raw, adjusted: override.adjusted },
    afterValue: { overrideVerdict: override.verdict },
    justification: override.justification,
  });
  await docClient.send(new TransactWriteCommand({
    TransactItems: [
      {
        ConditionCheck: {
          TableName: TABLE_NAME,
          Key: { PK: `EVALUATION#${evaluationId}`, SK: 'METADATA' },
          ConditionExpression:
            '#reviewStatus = :pendingReview OR #reviewStatus = :inReview',
          ExpressionAttributeNames: { '#reviewStatus': 'reviewStatus' },
          ExpressionAttributeValues: {
            ':pendingReview': 'pending_review',
            ':inReview': 'in_review',
          },
        },
      },
      {
        Update: {
          TableName: TABLE_NAME,
          Key: { PK: `EVALUATION#${evaluationId}`, SK: 'REVIEW' },
          UpdateExpression:
            'SET #ov = :ov, #oj = :oj, #ob = :ob, #oa = :oa, ' +
            '#oraw = :oraw, #oadj = :oadj, #updatedAt = :updatedAt',
          ExpressionAttributeNames: {
            '#ov': 'overrideVerdict',
            '#oj': 'overrideJustification',
            '#ob': 'overriddenBy',
            '#oa': 'overriddenAt',
            '#oraw': 'overrideRaw',
            '#oadj': 'overrideAdjusted',
            '#updatedAt': 'updatedAt',
          },
          ExpressionAttributeValues: {
            ':ov': override.verdict,
            ':oj': override.justification,
            ':ob': override.overriddenBy,
            ':oa': override.overriddenAt,
            ':oraw': override.raw,
            ':oadj': override.adjusted,
            ':updatedAt': override.overriddenAt,
          },
        },
      },
      auditEventPut(evaluationId, event),
    ],
  }));
}

/** Atomically append a bounded review note and its immutable audit event. */
export async function commitReviewNoteAction(
  evaluationId: string,
  note: ReviewNote
): Promise<void> {
  const event = buildAuditEvent({
    timestamp: note.at,
    actor: note.author,
    action: 'note',
    findingId: null,
    afterValue: { note: note.note },
  });
  await docClient.send(new TransactWriteCommand({
    TransactItems: [
      {
        ConditionCheck: {
          TableName: TABLE_NAME,
          Key: { PK: `EVALUATION#${evaluationId}`, SK: 'METADATA' },
          ConditionExpression:
            '#reviewStatus = :pendingReview OR #reviewStatus = :inReview',
          ExpressionAttributeNames: { '#reviewStatus': 'reviewStatus' },
          ExpressionAttributeValues: {
            ':pendingReview': 'pending_review',
            ':inReview': 'in_review',
          },
        },
      },
      {
        Update: {
          TableName: TABLE_NAME,
          Key: { PK: `EVALUATION#${evaluationId}`, SK: 'REVIEW' },
          UpdateExpression:
            'SET #notes = list_append(if_not_exists(#notes, :empty), :note), ' +
            '#updatedAt = :updatedAt',
          ExpressionAttributeNames: {
            '#notes': 'notes',
            '#updatedAt': 'updatedAt',
          },
          ExpressionAttributeValues: {
            ':note': [note],
            ':empty': [] as ReviewNote[],
            ':updatedAt': note.at,
          },
        },
      },
      auditEventPut(evaluationId, event),
    ],
  }));
}

// ---------------------------------------------------------------------
// Append-only audit EVENT log
// (pace-review-and-adjudication task 8.2, Req 7.6; actor-from-JWT Req 7.9/8.4)
// ---------------------------------------------------------------------
//
// The third audit layer (beside the REVIEW session and the DISPOSITION items):
// one immutable `AUDITEVENT#{timestamp}#{seq}` item per adjudication action,
// under `PK: EVALUATION#{id}`. The item shape, the {seq} ordering scheme, and
// the validating schema live in `audit-event.ts`; this section is only the
// DynamoDB write (append-only, conditional put) and the chronological read.

/**
 * How many attempts `appendAuditEvent` makes to land a unique SK before giving
 * up. Each collision (two events racing for the same timestamp+seq) bumps the
 * seq and retries; in practice one bump suffices, so a small bound is plenty.
 */
const AUDIT_EVENT_MAX_APPEND_ATTEMPTS = 8;

/**
 * Count the audit events already stored at an exact `timestamp` under an
 * evaluation, so the next event's `seq` is the count (0 for the first at that
 * timestamp). Queries `begins_with(SK, 'AUDITEVENT#{timestamp}#')` and returns
 * `Count` (`Select: 'COUNT'` — no item payloads, cheap).
 *
 * This is the seq source described in `audit-event.ts`: the next seq at a
 * timestamp is the number of events already there, which — zero-padded to a
 * fixed width — sorts lexicographically after all of them.
 */
async function countAuditEventsAt(
  evaluationId: string,
  timestamp: string
): Promise<number> {
  const result = await docClient.send(
    new QueryCommand({
      TableName: TABLE_NAME,
      KeyConditionExpression: 'PK = :pk AND begins_with(SK, :sk)',
      ExpressionAttributeValues: {
        ':pk': `EVALUATION#${evaluationId}`,
        ':sk': `${AUDIT_EVENT_SK_PREFIX}${timestamp}#`,
      },
      Select: 'COUNT',
    })
  );
  return result.Count ?? 0;
}

/**
 * Append ONE immutable audit event under an evaluation (task 8.2, Req 7.6).
 *
 * APPEND-ONLY by construction:
 *   - the item is written with a CONDITIONAL PutCommand
 *     (`attribute_not_exists(SK)`), so a given SK is NEVER overwritten — the
 *     log only grows;
 *   - there is deliberately NO update or delete path for an audit event in this
 *     module. Cross-handler ENFORCEMENT (rejecting UpdateItem/DeleteItem on
 *     `AUDITEVENT#`/`SNAPSHOT` items from any handler) is task 8.3.
 *
 * ORDERING: the SK is `AUDITEVENT#{timestamp}#{seq}` where `seq` is the count
 * of events already at that timestamp. If a concurrent writer took the same
 * (timestamp, seq) — the conditional put fails — we bump seq and retry, so two
 * events sharing a millisecond get distinct, order-preserving SKs (see
 * `audit-event.ts` for the full guarantee).
 *
 * VALIDATION: the event is normalized + validated by `buildAuditEvent`
 * (non-empty actor per Req 7.9, action in the enum, timestamp present) BEFORE
 * any DynamoDB call — an invalid event can never be persisted.
 *
 * TRUST: `event.actor` is the VERIFIED JWT identity supplied by the action
 * layer (`ctx.actor`); this writer stores what it is given and never derives
 * the actor from a client field.
 *
 * @param evaluationId Unique evaluation identifier
 * @param input        The event to record (eventId/timestamp defaulted)
 * @returns the persisted `AuditEvent` (with its assigned eventId/timestamp)
 */
export async function appendAuditEvent(
  evaluationId: string,
  input: AuditEventInput
): Promise<AuditEvent> {
  // Validate + normalize BEFORE any DynamoDB call (rejects empty actor, bad
  // action, missing timestamp). `event` carries a stable timestamp we reuse
  // for every seq attempt below.
  const event = buildAuditEvent(input);

  logger.info('Appending audit event', {
    evaluationId,
    action: event.action,
    findingId: event.findingId,
  });

  // Seed seq from the count already at this timestamp, then retry on collision.
  let seq = await countAuditEventsAt(evaluationId, event.timestamp);

  for (let attempt = 0; attempt < AUDIT_EVENT_MAX_APPEND_ATTEMPTS; attempt++) {
    const sortKey = formatAuditEventSortKey(event.timestamp, seq);
    try {
      await docClient.send(
        new PutCommand({
          TableName: TABLE_NAME,
          Item: {
            PK: `EVALUATION#${evaluationId}`,
            SK: sortKey,
            evaluationId,
            ...event,
          },
          // Append-only: never clobber an existing event at this SK.
          ConditionExpression: 'attribute_not_exists(SK)',
        })
      );

      logger.info('Audit event appended', {
        evaluationId,
        action: event.action,
        eventId: event.eventId,
        sortKey,
      });
      return event;
    } catch (error) {
      if (error instanceof ConditionalCheckFailedException) {
        // A concurrent writer took this (timestamp, seq). Bump and retry so
        // both events keep distinct, order-preserving SKs.
        logger.info('Audit-event SK collision; bumping seq and retrying', {
          evaluationId,
          sortKey,
        });
        seq += 1;
        continue;
      }
      logger.error('Error appending audit event', { evaluationId, error });
      throw error;
    }
  }

  // Exhausted the retry budget — surface a loud error rather than silently
  // dropping an audit event (this is the tamper-evidence foundation).
  throw new Error(
    `Failed to append audit event after ${AUDIT_EVENT_MAX_APPEND_ATTEMPTS} attempts (evaluation ${evaluationId})`
  );
}

/**
 * List every audit event under an evaluation in CHRONOLOGICAL (append) order.
 *
 * Queries `PK = EVALUATION#{id}` with `begins_with(SK, 'AUDITEVENT#')`
 * ASCENDING (`ScanIndexForward: true`), so the events come back in exactly the
 * order they were appended — the {seq} scheme guarantees this even for events
 * that share a millisecond (see `audit-event.ts`). Task 8.5's export and the
 * per-action tests read the trail through this.
 *
 * @param evaluationId Unique evaluation identifier
 * @returns The audit events, oldest first.
 */
export async function listAuditEvents(
  evaluationId: string
): Promise<AuditEvent[]> {
  try {
    logger.info('Listing audit events', { evaluationId });

    const events: AuditEvent[] = [];
    let exclusiveStartKey: Record<string, unknown> | undefined;
    do {
      const result = await docClient.send(
        new QueryCommand({
          TableName: TABLE_NAME,
          KeyConditionExpression: 'PK = :pk AND begins_with(SK, :sk)',
          ExpressionAttributeValues: {
            ':pk': `EVALUATION#${evaluationId}`,
            ':sk': AUDIT_EVENT_SK_PREFIX,
          },
          ExclusiveStartKey: exclusiveStartKey,
          ScanIndexForward: true,
        })
      );
      events.push(...(result.Items || []).map((item) => extractAuditEvent(item)));
      if (events.length > 10_000) {
        throw new Error('Audit-event query exceeded the safety limit');
      }
      exclusiveStartKey = result.LastEvaluatedKey;
    } while (exclusiveStartKey);

    logger.info('Audit events listed', { evaluationId, count: events.length });
    return events;
  } catch (error) {
    logger.error('Error listing audit events', { evaluationId, error });
    throw error;
  }
}

/**
 * Project a stored DynamoDB item back to an `AuditEvent`, dropping the
 * table-only key/binding fields (PK/SK/evaluationId).
 *
 * Pure and exported so the projection is unit-testable without a round-trip.
 */
export function extractAuditEvent(item: Record<string, any>): AuditEvent {
  return {
    eventId: item.eventId,
    timestamp: item.timestamp,
    actor: item.actor,
    action: item.action,
    findingId: item.findingId ?? null,
    beforeValue: item.beforeValue,
    afterValue: item.afterValue,
    justification: item.justification,
  };
}

// ---------------------------------------------------------------------
// Session-layer: open review + terminal raw/adjusted posture
// (pace-review-and-adjudication task 8.1, Req 7.1 / 7.4 / 7.5)
// ---------------------------------------------------------------------

/**
 * Record that a reviewer has OPENED an evaluation for review (task 8.1, Req
 * 7.1): stamp the `reviewer` and `startedAt` on the REVIEW session.
 *
 * Additive UpdateCommand (like `writeReviewApproval`): sets ONLY `reviewer` /
 * `startedAt` (and `updatedAt`) and never clobbers a sibling action's field.
 * It is written ONLY on the FIRST open — a `attribute_not_exists(reviewer)`
 * condition makes it write-once for the reviewer/startedAt pair, so a later
 * action by the same or another reviewer does not overwrite who opened the
 * review or when. A repeat call is a benign no-op.
 *
 * This is the storage primitive; the design's lifecycle move `pending_review →
 * in_review` is performed by the action layer alongside this call (it owns the
 * `setReviewStatus`), matching how approval/send-back own their status writes.
 *
 * TRUST: `reviewer` is the VERIFIED JWT `sub`, set server-side by the action
 * layer — never a client body field.
 *
 * @param evaluationId Unique evaluation identifier
 * @param reviewer     The verified JWT `sub` of the reviewer opening the review
 * @param startedAt    ISO-8601 open timestamp
 * @returns `true` if this call recorded the opener; `false` if one already existed.
 */
export async function startReviewSession(
  evaluationId: string,
  reviewer: string,
  startedAt: string
): Promise<boolean> {
  try {
    logger.info('Starting review session', { evaluationId, reviewer });

    await sendWrite(
      new UpdateCommand({
        TableName: TABLE_NAME,
        Key: {
          PK: `EVALUATION#${evaluationId}`,
          SK: 'REVIEW',
        },
        UpdateExpression:
          'SET #reviewer = :reviewer, #startedAt = :startedAt, #updatedAt = :updatedAt',
        ExpressionAttributeNames: {
          '#reviewer': 'reviewer',
          '#startedAt': 'startedAt',
          '#updatedAt': 'updatedAt',
        },
        ExpressionAttributeValues: {
          ':reviewer': reviewer,
          ':startedAt': startedAt,
          ':updatedAt': startedAt,
        },
        // Write-once for the opener: only record reviewer/startedAt the FIRST
        // time the review is opened, so who opened it (and when) is stable.
        ConditionExpression: 'attribute_not_exists(reviewer)',
      })
    );

    logger.info('Review session started', { evaluationId, reviewer });
    return true;
  } catch (error) {
    if (error instanceof ConditionalCheckFailedException) {
      // The review was already opened — preserve the original reviewer/
      // startedAt (benign no-op), do not overwrite.
      logger.info('Review session already opened; opener preserved', {
        evaluationId,
      });
      return false;
    }
    logger.error('Error starting review session', { evaluationId, reviewer, error });
    throw error;
  }
}

/**
 * Persist the TERMINAL raw + adjusted posture on the REVIEW session (task 8.1,
 * Req 7.4 / 7.5).
 *
 * When an evaluation reaches a terminal review state (approved → published, or
 * sent back → rejected), both the AI's original position (raw) and the
 * organization's adjudicated position (adjusted) must remain recoverable from
 * the session record. This additive UpdateCommand snapshots both per-framework
 * matrices onto the session under `terminalRaw` / `terminalAdjusted`, plus the
 * `terminalState` label and `terminalAt` timestamp — WITHOUT overwriting the
 * live raw/adjusted computed elsewhere or the override's own raw/adjusted.
 *
 * Additive and touch-only-own-fields, like the other session writers, so a
 * sibling action's fields are never clobbered.
 *
 * @param evaluationId Unique evaluation identifier
 * @param posture      `{ state, raw, adjusted, at }` — the terminal label, the
 *                     raw + adjusted per-framework matrices, and the timestamp.
 */
export async function writeTerminalPosture(
  evaluationId: string,
  posture: {
    state: 'published' | 'rejected';
    raw: Record<string, string>;
    adjusted: Record<string, string>;
    at: string;
  }
): Promise<void> {
  try {
    logger.info('Writing terminal posture', {
      evaluationId,
      state: posture.state,
    });

    await sendWrite(
      new UpdateCommand({
        TableName: TABLE_NAME,
        Key: {
          PK: `EVALUATION#${evaluationId}`,
          SK: 'REVIEW',
        },
        UpdateExpression:
          'SET #ts = :ts, #tr = :tr, #ta = :ta, #tat = :tat, #updatedAt = :updatedAt',
        ExpressionAttributeNames: {
          '#ts': 'terminalState',
          '#tr': 'terminalRaw',
          '#ta': 'terminalAdjusted',
          '#tat': 'terminalAt',
          '#updatedAt': 'updatedAt',
        },
        ExpressionAttributeValues: {
          ':ts': posture.state,
          ':tr': posture.raw,
          ':ta': posture.adjusted,
          ':tat': posture.at,
          ':updatedAt': posture.at,
        },
      })
    );

    logger.info('Terminal posture written', { evaluationId, state: posture.state });
  } catch (error) {
    logger.error('Error writing terminal posture', { evaluationId, error });
    throw error;
  }
}
