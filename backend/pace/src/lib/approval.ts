/**
 * The APPROVE action — the single gated path to publication
 * (pace-review-and-adjudication task 7.1, Requirements 4.4 / 4.5 / 4.6 / 6.1).
 *
 * WHAT THIS IS
 * ------------
 * This is the ONLY code path that reaches the Knowledge Base. Everything else
 * in the review layer (dispositions, edits, notes, the read path) prepares an
 * evaluation for this gate. The design's Actions section is explicit: "Only
 * Approve has a downstream consequence (remediation + publish + ArchitectIQ
 * grounding)." So this module is fail-closed by construction — publish is the
 * LAST thing it does and ONLY after every gate passes AND the remediation
 * phase succeeds. Nothing publishes before approval; a gate or remediation
 * failure leaves the evaluation UNpublished with its adjudication retained.
 *
 * SYNC/ASYNC SPLIT (the 29s HTTP-timeout fix, #SPLIT)
 * ---------------------------------------------------
 * Approval was ORIGINALLY one synchronous function: gate → record → remediate
 * → publish, all inside the HTTP request. But remediation is a second Bedrock
 * call that runs for minutes, and the PACE HTTP API caps a request at 29s, so
 * the client ALWAYS got a 503 even when the Lambda ran to completion. The
 * fail-closed logic was correct (nothing published, eval marked failed), but
 * the architecture was wrong. The flow now splits at the natural seam, exactly
 * mirroring the shipped `start-evaluation → process-evaluation` async pattern:
 *
 *   - `approveEvaluation` (THIS stays synchronous, fast): LOAD + ALL GATES +
 *     RECORD the approver + the `approve` audit event + setReviewStatus
 *     ('in_review'). Returns in well under 29s. The handler runs this
 *     synchronously so a bad approve still gets its 4xx IMMEDIATELY, then
 *     async-invokes the worker and returns 202.
 *   - `processApproval` (the slow tail, run in the async worker Lambda
 *     `process-approval`): compute raw/adjusted matrices → REMEDIATE (open
 *     gaps only) → fail-closed on failure → PUBLISH the adjudicated posture →
 *     setReviewStatus('published') → writeTerminalPosture. Idempotent: a
 *     duplicate async delivery of an already-`published` evaluation is a clean
 *     no-op (Lambda delivers 'Event' invokes at-least-once).
 *
 * THE ORDER (fail-closed)
 * -----------------------
 *   -- `approveEvaluation` (synchronous gate) --
 *   a. LOAD    — evaluation status (404 if missing), working results, and the
 *                per-finding dispositions.
 *   b. GATE    — reject WITHOUT publishing if ANY of:
 *                  1. a working finding has NO disposition (undispositioned)
 *                     → UndispositionedFindingsError (409). NOTE: this is
 *                     STRICTER than the adjusted-verdict default, where an
 *                     un-adjudicated finding counts as `open`. For the VERDICT
 *                     math an un-adjudicated finding still counts; for
 *                     APPROVAL the reviewer must have EXPLICITLY acted on every
 *                     finding (Req 4.4: "all of an evaluation's findings have a
 *                     disposition"). The two rules serve different purposes and
 *                     deliberately differ.
 *                  2. any unresolved follow-up flag (`hasUnresolvedFollowUps`)
 *                     → UnresolvedFollowUpError (409) (Req 4.5).
 *                  3. a non-`open` disposition missing its required
 *                     justification → MissingJustificationError (400). The
 *                     disposition schema enforces this on WRITE; we re-verify
 *                     defensively here so a somehow-stored bad disposition
 *                     cannot slip through the gate.
 *                  4. separation of duties: the approver is the sole runner
 *                     → SeparationOfDutiesError (403) (design Error table).
 *   c. RECORD  — write the approver identity + approvedAt onto the REVIEW
 *                session item, append the `approve` audit event, and move
 *                reviewStatus toward approval (`in_review`, the interim before
 *                publish — see the lifecycle note below). Returns here.
 *
 *   -- `processApproval` (async worker tail) --
 *   d. REMEDIATE — recompute raw/adjusted matrices, then call
 *                `runRemediationPhase` for the surviving `open` gaps ONLY. If
 *                it FAILS: mark the evaluation `failed` on the remediation
 *                step, RETAIN the adjudicated findings/dispositions, and do NOT
 *                publish (design Error table) → RemediationFailedError.
 *   e. PUBLISH — assemble the ADJUDICATED `AnalysisOutput` (open findings
 *                with remediation plus risk-accepted findings that remain
 *                unmet and counted, plus the adjusted per-framework verdict)
 *                and call `publishValidatedService`.
 *                Only AFTER a successful publish set reviewStatus = `published`
 *                (Req 4.6 / 6.1: approval is the only publish trigger), then
 *                writeTerminalPosture.
 *
 * LIFECYCLE MODELING NOTE
 * -----------------------
 * The design's state machine names interim states `approving` / `remediating`,
 * but the shipped `ReviewStatus` vocabulary (dynamo-client) is only
 * `pending_review | in_review | rejected | published`. Rather than widen that
 * enum here (a cross-cutting change owned by the state-model task), this action
 * keeps the evaluation at `in_review` through remediation and flips it to
 * `published` ONLY on a successful publish. The important invariant — that
 * `published` is never set before remediation succeeds and publish completes —
 * holds regardless of whether the interim is named. A remediation failure is
 * recorded on the assessment-phase `status` (`failed`) via
 * `updateEvaluationStatus`, matching how the pipeline records terminal failure.
 * The `in_review` state set by `approveEvaluation` is also the handoff signal
 * to the async worker: `processApproval` treats an already-`published`
 * evaluation as a terminal no-op (idempotent re-delivery guard).
 *
 * SEPARATION OF DUTIES (Req 10.1 / 10.2, design Error table)
 * ----------------------------------------------------------
 * Task 11 makes SoD a TWO-part rule, both enforced server-side against the
 * VERIFIED JWT (never a client value):
 *
 *   1. ROLE (Req 10.1): the approver MUST hold the reviewer/approver Cognito
 *      group (`REVIEWER_GROUP` = `forge-pace-reviewer`) — a HIGHER privilege
 *      than the `forge-pace-admin` role that merely runs evaluations. The
 *      approve handler checks this first for a fast 403; this action layer
 *      RE-ENFORCES it over the approver's verified groups (`ctx.groups`) as
 *      defence in depth, throwing `NotReviewerError` so the group rule holds
 *      even if a future caller reaches this layer directly.
 *   2. RUNNER≠APPROVER (Req 10.2): the sole runner cannot self-approve. The
 *      approver's verified `sub` MUST differ from the evaluation runner's
 *      `userId` (`getEvaluationStatus().userId`). "Sole runner" is interpreted
 *      as "no distinct reviewer approved it" — a distinct reviewer's
 *      participation is captured as the approver identity here, so blocking
 *      approver == runner is the concrete realization of Req 10.2.
 *
 * Together: an approval is valid only when a reviewer-group member who is NOT
 * the evaluation's runner approves it. `ctx.groups` are the approver's VERIFIED
 * Cognito groups, supplied by the handler from the JWT authorizer claims — a
 * client cannot assert its own role.
 *
 * PURITY / TESTABILITY
 * --------------------
 * All I/O goes through the injectable `deps` seam (`!22` convention: no module
 * mocking; tests overwrite the properties of `deps`). The gate logic and the
 * adjudicated-posture assembly are otherwise pure, so the whole flow is
 * offline-testable with the Bedrock/publish/dynamo boundary stubbed.
 */

import { Logger } from '@aws-lambda-powertools/logger';
import type { AnalysisOutput, Disposition } from './analysis-schema.js';
import {
  dispositionCountsTowardVerdict,
  dispositionRequiresJustification,
  isValidRiskAcceptanceExpiry,
} from './analysis-schema.js';
import { REVIEWER_GROUP } from './auth-claims.js';
import { deriveFindingId } from './finding-id.js';
import { screenRemediation, screenRemediationCode } from './remediation-guard.js';
import { hasUnresolvedFollowUps } from './adjudication.js';
import {
  buildAdjudicatedFrameworkVerdicts,
  computeAdjustedMatrix,
  computeRawMatrix,
  type AdjustableFinding,
  type FindingDisposition,
} from './adjusted-verdict.js';
import {
  getEvaluationStatus,
  getEvaluationResults,
  getOriginalSnapshot,
  getReviewStatus,
  getReviewSession,
  listDispositions,
  setReviewStatus,
  updateEvaluationStatus,
  writeReviewApproval,
  writeTerminalPosture,
  saveAdjudicatedResults,
  appendAuditEvent,
  type DispositionRecord,
} from './dynamo-client.js';
import {
  runRemediationPhase,
  type OpenGap,
} from '../functions/remediate-evaluation/handler.js';
import {
  publishValidatedService,
  type AdjudicatedExclusion,
} from './validated-service-publisher.js';

const logger = new Logger({ serviceName: 'approval' });

/**
 * Injectable seam. Every boundary the approve flow touches — DynamoDB reads,
 * the review-session/status writes, the Bedrock remediation call, and the S3
 * publish — goes through here so tests run offline with no AWS/network.
 */
export const deps = {
  getEvaluationStatus,
  getEvaluationResults,
  getOriginalSnapshot,
  getReviewStatus,
  getReviewSession,
  listDispositions,
  setReviewStatus,
  updateEvaluationStatus,
  writeReviewApproval,
  writeTerminalPosture,
  saveAdjudicatedResults,
  appendAuditEvent,
  runRemediationPhase,
  publishValidatedService,
};

/** A working finding as it lives in the RESULTS item (a gap). */
type Finding = AnalysisOutput['gaps'][number];

// ---------------------------------------------------------------------
// Typed gate errors — the handler maps each to its own status code.
// ---------------------------------------------------------------------

/** The evaluation does not exist. Handler → 404. */
export class EvaluationNotFoundError extends Error {
  constructor(public readonly evaluationId: string) {
    super(`Evaluation not found: ${evaluationId}`);
    this.name = 'EvaluationNotFoundError';
  }
}

/** The evaluation has no working results to approve. Handler → 404. */
export class EvaluationResultsNotFoundError extends Error {
  constructor(public readonly evaluationId: string) {
    super(`Evaluation results not found: ${evaluationId}`);
    this.name = 'EvaluationResultsNotFoundError';
  }
}

/**
 * One or more working findings have no disposition. Approval requires the
 * reviewer to have explicitly acted on EVERY finding (Req 4.4). Handler → 409.
 */
export class UndispositionedFindingsError extends Error {
  constructor(public readonly findingIds: string[]) {
    super(
      `Approval blocked: ${findingIds.length} finding(s) have no disposition`
    );
    this.name = 'UndispositionedFindingsError';
  }
}

/** An unresolved follow-up flag blocks approval (Req 4.5). Handler → 409. */
export class UnresolvedFollowUpError extends Error {
  constructor() {
    super('Approval blocked: an unresolved follow-up flag exists');
    this.name = 'UnresolvedFollowUpError';
  }
}

/**
 * A stored non-`open` disposition is missing its required justification
 * (defensive re-check of the schema's write-time rule). Handler → 400.
 */
export class MissingJustificationError extends Error {
  constructor(public readonly findingIds: string[]) {
    super(
      `Approval rejected: ${findingIds.length} disposition(s) missing a required justification`
    );
    this.name = 'MissingJustificationError';
  }
}

export class ExpiredRiskAcceptanceError extends Error {
  constructor(public readonly findingIds: string[]) {
    super(
      `Approval blocked: ${findingIds.length} risk acceptance(s) are expired or invalid`
    );
    this.name = 'ExpiredRiskAcceptanceError';
  }
}

/**
 * Separation of duties: the sole runner cannot self-approve (design Error
 * table, Req 10.2). Handler → 403.
 */
export class SeparationOfDutiesError extends Error {
  constructor(public readonly actor: string) {
    super('Approval rejected: the runner of an evaluation cannot be its sole approver');
    this.name = 'SeparationOfDutiesError';
  }
}

/**
 * The approver does not hold the reviewer/approver Cognito group (Req 10.1).
 * A defence-in-depth re-check of the handler's group gate, against the
 * approver's VERIFIED groups. Handler → 403.
 */
export class NotReviewerError extends Error {
  constructor(public readonly actor: string) {
    super(
      `Approval rejected: the ${REVIEWER_GROUP} role is required to approve an evaluation`
    );
    this.name = 'NotReviewerError';
  }
}

/** The async worker was not reached from a persisted, gated approval. */
export class InvalidApprovalStateError extends Error {
  constructor(message: string) {
    super(`Approval processing rejected: ${message}`);
    this.name = 'InvalidApprovalStateError';
  }
}

/**
 * The remediation phase failed after approval. The evaluation is marked
 * `failed` on the remediation step, its adjudication is retained, and nothing
 * is published (design Error table). Handler → 502.
 */
export class RemediationFailedError extends Error {
  constructor(public readonly cause: unknown) {
    super(
      `Remediation phase failed after approval: ${
        cause instanceof Error ? cause.message : String(cause)
      }`
    );
    this.name = 'RemediationFailedError';
  }
}

/** The server-established approver attribution — the verified JWT `sub`. */
export interface ApproveContext {
  /** Verified JWT `sub` — the approver. NEVER client-supplied. */
  actor: string;
  /**
   * The approver's VERIFIED Cognito groups, from the JWT authorizer claims
   * (supplied by the handler via `getGroups(event)`). Used to enforce the
   * reviewer-role half of separation of duties (Req 10.1). NEVER
   * client-supplied. Optional so older callers/tests still type-check; when
   * absent it is treated as no groups, which fails the reviewer check closed.
   */
  groups?: readonly string[];
  /** ISO-8601 approval time. Defaults to `new Date().toISOString()`. */
  at?: string;
}

/**
 * The successful result of the SYNCHRONOUS approval gate (`approveEvaluation`).
 * The gate has passed, the approver is recorded, and the evaluation is at
 * `in_review` awaiting the async worker's remediate+publish tail. The verdict
 * matrices and the published S3 key are NOT known yet — they are produced by
 * `processApproval`.
 */
export interface ApproveResult {
  evaluationId: string;
  /**
   * `in_review` — the interim lifecycle state the gate lands the evaluation in.
   * Publication (`published`) is set by `processApproval` after remediation.
   */
  reviewStatus: 'in_review';
  approver: string;
  approvedAt: string;
}

/**
 * The successful result of the ASYNC approval tail (`processApproval`):
 * remediation ran, the adjudicated posture published, and the evaluation is
 * terminal (`published`).
 */
export interface ProcessApprovalResult {
  evaluationId: string;
  reviewStatus: 'published';
  approver: string;
  /** The adjusted per-framework verdict matrix that was published. */
  adjusted: Record<string, string>;
  /** The published document's S3 key + KB ingestion job id (if any). */
  s3Key: string;
  ingestionJobId: string | null;
  /** True when a duplicate async delivery was suppressed (already published). */
  alreadyPublished?: boolean;
}

/** The publish target (bucket/prefix/kb/dataSource) — read from env by the worker. */
export interface PublishConfig {
  bucket: string;
  prefix: string;
  kbId: string;
  dataSourceId: string;
}

/**
 * Is a finding `open` (i.e. it survives review and gets remediation +
 * counts toward the adjusted verdict)?
 *
 * By the time we reach remediation the gate has already guaranteed EVERY
 * finding has a disposition and NO follow-up flag is unresolved, so an
 * absent disposition cannot occur here. We still treat absent-as-open
 * defensively to match the adjusted-verdict semantics. A flagged finding
 * stays `state: 'open'`, but the gate blocks approval while any flag is
 * unresolved, so no flagged finding reaches this point.
 */
function isCountedDisposition(disposition: Disposition | undefined): boolean {
  return (
    disposition === undefined ||
    dispositionCountsTowardVerdict(disposition.state)
  );
}

function requiresRemediation(disposition: Disposition | undefined): boolean {
  return disposition === undefined || disposition.state === 'open';
}

function invalidRiskAcceptanceIds(
  records: readonly DispositionRecord[],
  at: string
): string[] {
  const now = Date.parse(at);
  return records
    .filter(({ disposition }) => {
      if (disposition.state !== 'risk_accepted') return false;
      if (!disposition.authorityRef?.trim() || !disposition.expiry) return true;
      if (!isValidRiskAcceptanceExpiry(disposition.expiry)) return true;
      return Date.parse(disposition.expiry) <= now;
    })
    .map(({ findingId }) => findingId);
}

/**
 * SYNCHRONOUS approval gate: load, run ALL gates, record the approver + the
 * `approve` audit event, and move reviewStatus to `in_review`. Does NOT
 * remediate or publish — that slow tail is `processApproval`, run in the async
 * worker. Fast enough to complete well within the 29s HTTP window; the handler
 * runs it synchronously so a bad approve still gets its 4xx immediately, then
 * fires the async worker and returns 202.
 *
 * Every typed gate error (EvaluationNotFoundError / ...Results... /
 * Undispositioned / UnresolvedFollowUp / MissingJustification / NotReviewer /
 * SeparationOfDuties) is thrown here, UNCHANGED, so the handler's status-code
 * mapping is unaffected by the split.
 *
 * @param evaluationId The evaluation to approve
 * @param ctx          The verified approver identity (JWT `sub`)
 */
export async function approveEvaluation(
  evaluationId: string,
  ctx: ApproveContext
): Promise<ApproveResult> {
  const approver = ctx.actor;
  const approvedAt = ctx.at ?? new Date().toISOString();
  const approverGroups = ctx.groups ?? [];

  // --- a. LOAD ----------------------------------------------------------
  const status = await deps.getEvaluationStatus(evaluationId);
  if (!status) {
    throw new EvaluationNotFoundError(evaluationId);
  }
  const currentReviewStatus = await deps.getReviewStatus(evaluationId);
  if (
    currentReviewStatus !== 'pending_review' &&
    currentReviewStatus !== 'in_review'
  ) {
    throw new InvalidApprovalStateError(
      `review is not approvable in state ${currentReviewStatus ?? 'unknown'}`
    );
  }

  const [results, dispositionRecords] = await Promise.all([
    deps.getEvaluationResults(evaluationId),
    deps.listDispositions(evaluationId),
  ]);
  if (!results) {
    throw new EvaluationResultsNotFoundError(evaluationId);
  }

  // Index dispositions by the STABLE finding id (never by array position).
  const dispositionById = new Map<string, Disposition>();
  for (const { findingId, disposition } of dispositionRecords) {
    dispositionById.set(findingId, disposition);
  }

  // Resolve each working finding's stable id once, reused by every gate.
  const workingWithId = results.gaps.map((finding) => ({
    finding,
    findingId: finding.findingId ?? deriveFindingId(finding),
  }));

  // --- b. GATE ----------------------------------------------------------
  // 1. Every finding must be EXPLICITLY dispositioned (Req 4.4). Stricter
  //    than the verdict math's absent-as-open default — see module header.
  const undispositioned = workingWithId
    .filter(({ findingId }) => !dispositionById.has(findingId))
    .map(({ findingId }) => findingId);
  if (undispositioned.length > 0) {
    logger.warn('Approval blocked: undispositioned findings', {
      evaluationId,
      count: undispositioned.length,
    });
    throw new UndispositionedFindingsError(undispositioned);
  }

  // 2. No unresolved follow-up flag (Req 4.5). Reuse the shared predicate.
  if (hasUnresolvedFollowUps(dispositionRecords)) {
    logger.warn('Approval blocked: unresolved follow-up flag', { evaluationId });
    throw new UnresolvedFollowUpError();
  }

  // 3. Defensive: every non-`open` disposition must carry a justification.
  //    (The schema enforces this on write; re-verify so a somehow-stored bad
  //    disposition cannot slip through the publish gate.)
  const missingJustification = dispositionRecords
    .filter(
      ({ disposition }) =>
        dispositionRequiresJustification(disposition.state) &&
        (disposition.justification === undefined ||
          disposition.justification.trim().length === 0)
    )
    .map(({ findingId }) => findingId);
  if (missingJustification.length > 0) {
    logger.warn('Approval rejected: disposition missing justification', {
      evaluationId,
      count: missingJustification.length,
    });
    throw new MissingJustificationError(missingJustification);
  }

  const invalidRiskAcceptances = invalidRiskAcceptanceIds(
    dispositionRecords,
    approvedAt
  );
  if (invalidRiskAcceptances.length > 0) {
    throw new ExpiredRiskAcceptanceError(invalidRiskAcceptances);
  }

  // 4. Reviewer ROLE (Req 10.1): the approver MUST hold the reviewer/approver
  //    Cognito group. Re-enforced here over the approver's VERIFIED groups
  //    (defence in depth — the handler already fast-failed a non-reviewer),
  //    so the group rule holds even if this layer is reached directly. A
  //    client cannot assert its own role: `ctx.groups` come from the JWT.
  if (!approverGroups.includes(REVIEWER_GROUP)) {
    logger.warn('Approval rejected: approver lacks the reviewer role', {
      evaluationId,
      requiredGroup: REVIEWER_GROUP,
    });
    throw new NotReviewerError(approver);
  }

  // 5. Separation of duties (Req 10.2): the sole runner cannot self-approve.
  //    The approver's verified `sub` must differ from the runner's `userId`.
  //    Combined with gate 4, an approval is valid only when a reviewer-group
  //    member who is NOT the runner approves it.
  if (approver === status.userId) {
    logger.warn('Approval rejected: separation of duties (runner == approver)', {
      evaluationId,
    });
    throw new SeparationOfDutiesError(approver);
  }

  // --- Compute raw + adjusted matrices for the approve audit event. ONE
  //     canonical rule, two finding sets: raw over the immutable snapshot's
  //     findings, adjusted over the surviving `open` working findings.
  //     Read-only. The async worker recomputes these for the terminal posture
  //     from the same inputs. ----------------------------------------------
  const snapshot = await deps.getOriginalSnapshot(evaluationId);
  const rawFindings: AdjustableFinding[] =
    (snapshot?.gaps as AdjustableFinding[] | undefined) ??
    (results.gaps as AdjustableFinding[]);
  const adjustableWorking: AdjustableFinding[] =
    results.gaps as AdjustableFinding[];
  const findingDispositions: FindingDisposition[] = dispositionRecords.map(
    (r: DispositionRecord) => ({
      findingId: r.findingId,
      disposition: r.disposition,
    })
  );
  const rawMatrix = computeRawMatrix(rawFindings);
  const adjusted = computeAdjustedMatrix(adjustableWorking, findingDispositions);

  // --- c. RECORD the approver + move toward approval --------------------
  // Record BEFORE the async worker runs so the approver attribution is durable
  // even if remediation subsequently fails (the adjudication is retained).
  await deps.writeReviewApproval(evaluationId, approver, approvedAt);
  // Interim lifecycle state through remediation — NOT published yet. `in_review`
  // stands in for the design's `approving`/`remediating` (see module header);
  // `published` is set ONLY after a successful publish, in `processApproval`.
  // It is also the handoff signal to the async worker.
  await deps.setReviewStatus(evaluationId, 'in_review');

  // Audit event: `approve` (evaluation-level → findingId null). Recorded at the
  // point approval is GRANTED (after all gates pass, before remediation) so the
  // decision is captured even if remediation later fails; before/after are the
  // raw vs adjusted verdict headline the approval publishes. actor = ctx.actor
  // (verified JWT), never a client value.
  await deps.appendAuditEvent(evaluationId, {
    timestamp: approvedAt,
    actor: approver,
    action: 'approve',
    findingId: null,
    beforeValue: { rawMatrix },
    afterValue: { adjustedMatrix: adjusted },
  });

  logger.info('Evaluation approval gated and recorded; dispatching worker', {
    evaluationId,
    approver,
  });

  // The gate is done. The async worker (`processApproval`) performs the slow
  // remediate+publish tail and flips the evaluation to `published`.
  return {
    evaluationId,
    reviewStatus: 'in_review',
    approver,
    approvedAt,
  };
}

/**
 * ASYNC approval tail: remediate the surviving open gaps, then publish the
 * adjudicated posture. Fail-closed and idempotent. Invoked by the
 * `process-approval` worker Lambda AFTER `approveEvaluation` has gated and
 * recorded the approver (reviewStatus `in_review`).
 *
 * IDEMPOTENCY: Lambda delivers `Event` invokes at-least-once, so a duplicate
 * delivery of an already-`published` evaluation is a clean no-op — it must NOT
 * re-run remediation or double-publish. The terminal-state guard below checks
 * `getReviewStatus` and returns early when the evaluation is already
 * `published`.
 *
 * @param evaluationId  The evaluation whose gated approval is persisted
 * @param publishConfig The publish target loaded from trusted environment config
 */
export async function processApproval(
  evaluationId: string,
  publishConfig: PublishConfig
): Promise<ProcessApprovalResult> {
  // A worker invocation carries no identity or authorization claims. Recover
  // the approver exclusively from the REVIEW record written by the gated HTTP
  // path, and require the expected lifecycle state before doing any work.
  const reviewStatus = await deps.getReviewStatus(evaluationId);
  const reviewSession = await deps.getReviewSession(evaluationId);

  if (reviewStatus === 'published') {
    logger.info('processApproval: already published, suppressing duplicate', {
      evaluationId,
    });
    return {
      evaluationId,
      reviewStatus: 'published',
      approver: reviewSession?.approver ?? '',
      adjusted: {},
      s3Key: '',
      ingestionJobId: null,
      alreadyPublished: true,
    };
  }

  if (
    reviewStatus !== 'in_review' ||
    !reviewSession?.approver ||
    !reviewSession.approvedAt
  ) {
    throw new InvalidApprovalStateError(
      'no persisted gated approval is ready for processing'
    );
  }

  const approver = reviewSession.approver;
  const approvedAt = reviewSession.approvedAt;

  // --- LOAD the gated inputs (status, results, dispositions) ------------
  const status = await deps.getEvaluationStatus(evaluationId);
  if (!status) {
    throw new EvaluationNotFoundError(evaluationId);
  }
  const [results, dispositionRecords] = await Promise.all([
    deps.getEvaluationResults(evaluationId),
    deps.listDispositions(evaluationId),
  ]);
  if (!results) {
    throw new EvaluationResultsNotFoundError(evaluationId);
  }

  // Index dispositions by the STABLE finding id (never by array position).
  const dispositionById = new Map<string, Disposition>();
  for (const { findingId, disposition } of dispositionRecords) {
    dispositionById.set(findingId, disposition);
  }
  const workingWithId = results.gaps.map((finding) => ({
    finding,
    findingId: finding.findingId ?? deriveFindingId(finding),
  }));

  // Re-run every data-dependent gate in the worker. The HTTP request and this
  // async invocation are separated in time, so dispositions or lifecycle data
  // may have changed after the initial approval request.
  const undispositioned = workingWithId
    .filter(({ findingId }) => !dispositionById.has(findingId))
    .map(({ findingId }) => findingId);
  if (undispositioned.length > 0) {
    throw new UndispositionedFindingsError(undispositioned);
  }
  if (hasUnresolvedFollowUps(dispositionRecords)) {
    throw new UnresolvedFollowUpError();
  }
  const missingJustification = dispositionRecords
    .filter(
      ({ disposition }) =>
        dispositionRequiresJustification(disposition.state) &&
        !disposition.justification?.trim()
    )
    .map(({ findingId }) => findingId);
  if (missingJustification.length > 0) {
    throw new MissingJustificationError(missingJustification);
  }
  const invalidRiskAcceptances = invalidRiskAcceptanceIds(
    dispositionRecords,
    approvedAt
  );
  if (invalidRiskAcceptances.length > 0) {
    throw new ExpiredRiskAcceptanceError(invalidRiskAcceptances);
  }
  if (approver === status.userId) {
    throw new SeparationOfDutiesError(approver);
  }

  // --- Recompute raw + adjusted matrices (for the terminal posture + the
  //     response). Same canonical rule as the gate. ----------------------
  const snapshot = await deps.getOriginalSnapshot(evaluationId);
  const rawFindings: AdjustableFinding[] =
    (snapshot?.gaps as AdjustableFinding[] | undefined) ??
    (results.gaps as AdjustableFinding[]);
  const adjustableWorking: AdjustableFinding[] =
    results.gaps as AdjustableFinding[];
  const findingDispositions: FindingDisposition[] = dispositionRecords.map(
    (r: DispositionRecord) => ({
      findingId: r.findingId,
      disposition: r.disposition,
    })
  );
  const rawMatrix = computeRawMatrix(rawFindings);
  const adjusted = computeAdjustedMatrix(adjustableWorking, findingDispositions);

  // Findings that remain in compliance math include both open and formally
  // risk-accepted requirements. Only open findings receive generated
  // remediation; accepted risk remains explicitly unresolved.
  const countedFindings = workingWithId.filter(({ findingId }) =>
    isCountedDisposition(dispositionById.get(findingId))
  );
  const remediationFindings = workingWithId.filter(({ findingId }) =>
    requiresRemediation(dispositionById.get(findingId))
  );

  // --- d. REMEDIATE the surviving OPEN findings ONLY ------------------------
  const openGaps: OpenGap[] = remediationFindings.map(({ finding, findingId }) => ({
    findingId,
    dimension: finding.dimension,
    finding: finding.finding,
    policyCitation: finding.policyCitation,
    framework: finding.framework,
    severity: finding.severity,
    isMitigatable: finding.isMitigatable,
    ...(finding.hardStopReason !== undefined
      ? { hardStopReason: finding.hardStopReason }
      : {}),
  }));

  let remediation: Awaited<ReturnType<typeof deps.runRemediationPhase>>;
  try {
    remediation = await deps.runRemediationPhase(openGaps, status.serviceName);
  } catch (error) {
    // Fail-closed: mark the evaluation failed on the remediation step, RETAIN
    // the adjudicated findings/dispositions, do NOT publish (design Error
    // table). The reviewStatus stays `in_review` (never `published`).
    logger.error('Remediation phase failed after approval; not publishing', {
      evaluationId,
      error,
    });
    await deps.updateEvaluationStatus(
      evaluationId,
      'failed',
      'Remediation phase failed after approval'
    );
    throw new RemediationFailedError(error);
  }

  // --- e. PUBLISH the ADJUDICATED posture -------------------------------
  // Assemble the AnalysisOutput handed to the publisher from the adjudicated
  // posture, not the raw AI snapshot:
  //   - gaps: open findings with phase-2 remediation plus risk-accepted
  //     findings without remediation, because those requirements remain unmet;
  //   - remediationSteps: the prioritized plan for open findings from phase 2;
  //   - strengths and cross-cutting phase-1 outputs: carried through unchanged.
  // The publisher computes its headline over both open and accepted-risk gaps,
  // which keeps accepted mitigatable gaps conditional and accepted hard stops
  // not approved.
  // Compensating control (PCSR F30): model-generated snippets are screened
  // against the deny-list before they are persisted or published. A snippet
  // that fails keeps its summary and has its code replaced by a note.
  const screenedRemediationGaps = remediation.gaps.map((gap) => ({
    ...gap,
    remediation: screenRemediation(gap.remediation),
  }));
  const blockedSnippets = remediation.gaps.filter(
    (gap) => !screenRemediationCode(gap.remediation.code).allowed
  ).length;
  if (blockedSnippets > 0) {
    logger.warn('Generated remediation snippets blocked by deny-list', {
      evaluationId,
      blockedSnippets,
    });
  }
  const publishedGaps: Finding[] = buildAdjudicatedGaps(
    countedFindings.map((o) => o.finding),
    countedFindings.map((o) => o.findingId),
    screenedRemediationGaps
  ).map((finding) => {
    const findingId = finding.findingId ?? deriveFindingId(finding);
    const disposition = dispositionById.get(findingId);
    if (disposition?.state !== 'risk_accepted') return finding;

    // A risk decision must not look like the requirement was fixed. Remove any
    // stale remediation carried by a legacy working result and attach only the
    // accepted-risk audit projection.
    const { remediation: _staleRemediation, ...unmetFinding } = finding;
    void _staleRemediation;
    return {
      ...unmetFinding,
      disposition: {
        state: disposition.state,
        justification: disposition.justification,
        decidedBy: disposition.decidedBy,
        decidedAt: disposition.decidedAt,
        authorityRef: disposition.authorityRef,
        expiry: disposition.expiry,
      },
    };
  });

  // The S3 publish output carries the adjudicated counted gaps with the raw
  // framework rows unchanged. The document headline is recomputed from the
  // counted gaps, so it reflects both open and accepted-risk requirements. The
  // adjusted row recompute below applies only to the RESULTS write-back.
  const adjudicatedOutput: AnalysisOutput = {
    frameworkVerdicts: results.frameworkVerdicts,
    gaps: publishedGaps,
    strengths: results.strengths,
    costOptimizations: results.costOptimizations,
    roiAnalysis: results.roiAnalysis,
    frameworkOverlap: results.frameworkOverlap,
    remediationSteps: remediation.remediationSteps,
  };

  // The RESULTS write-back is identical to the publish object except that its
  // per-framework rows are recomputed over every counted finding. Open and
  // accepted-risk findings therefore remain in the gap/count/verdict rows;
  // only N/A, compensated, and dismissed findings are omitted. Raw snapshot
  // rows remain available through the review and audit surfaces.
  const resultsWriteBack: AnalysisOutput = {
    ...adjudicatedOutput,
    frameworkVerdicts: buildAdjudicatedFrameworkVerdicts(
      results.frameworkVerdicts,
      countedFindings.map((o) => o.finding) as AdjustableFinding[]
    ),
  };

  // Assemble findings genuinely excluded from verdict math: N/A and
  // compensating-control decisions. Accepted risk is not an exclusion; it is a
  // counted gap above. Dismissed findings remain snapshot-only.
  const exclusions = buildAdjudicatedExclusions(results.gaps, dispositionById);

  const { s3Key, ingestionJobId } = await deps.publishValidatedService({
    bucket: publishConfig.bucket,
    prefix: publishConfig.prefix,
    kbId: publishConfig.kbId,
    dataSourceId: publishConfig.dataSourceId,
    serviceName: status.serviceName,
    evaluatedBy: approver,
    evaluationId,
    results: adjudicatedOutput,
    exclusions,
  });

  // --- PERSIST the adjudicated posture back to RESULTS + METADATA -------
  // RESULTS contains every counted finding: open gaps with generated
  // remediation and accepted-risk gaps with authority/expiry but no
  // remediation. N/A, compensated, and dismissed findings remain in the
  // review/audit records. The metadata verdict is computed from the same
  // counted gaps, so a card cannot turn green merely because risk was accepted.
  // The immutable raw snapshot remains unchanged.
  //
  // ORDERING DECISION (write-back BEFORE setReviewStatus('published')): the S3
  // publish has already happened, but it is idempotent — publishValidatedService
  // overwrites the same key, so a re-run re-publishes harmlessly. By doing the
  // RESULTS/METADATA write-back BEFORE flipping reviewStatus to `published`, a
  // write-back failure here leaves reviewStatus NOT yet `published`, so the
  // idempotency guard at the top does NOT short-circuit a re-delivery and the
  // at-least-once retry can complete the write-back AND the status flip. This
  // keeps RESULTS and reviewStatus consistent: `published` is never observed
  // without the adjudicated RESULTS already in place. The error is loud but
  // POST-publish — the S3 doc + review record remain the source of truth.
  await deps.saveAdjudicatedResults(evaluationId, resultsWriteBack);

  // Persist the terminal posture before publishing the terminal lifecycle.
  // A retry may safely overwrite the same S3 key and RESULTS record, but no
  // caller may ever observe `published` without the complete audit posture.
  await deps.writeTerminalPosture(evaluationId, {
    state: 'published',
    raw: rawMatrix,
    adjusted,
    at: approvedAt,
  });

  // Only NOW, after publish, RESULTS write-back, and terminal audit posture,
  // is the lifecycle exposed as published.
  await deps.setReviewStatus(evaluationId, 'published');

  logger.info('Evaluation approved and published', {
    evaluationId,
    approver,
    openGapCount: openGaps.length,
    s3Key,
  });

  return {
    evaluationId,
    reviewStatus: 'published',
    approver,
    adjusted,
    s3Key,
    ingestionJobId,
  };
}

/**
 * Merge phase-2 remediation snippets into counted findings. Open findings may
 * receive a matching remediation; accepted-risk findings have none and are
 * stripped of any stale remediation by the approval assembly above.
 *
 * Binding is by STABLE findingId first (the model echoes it back when given),
 * falling back to the identifying tuple (framework + policyCitation +
 * dimension) — never by array position. A finding with no matching remediation
 * (e.g. a hard-stop the model returned without a snippet) is still published,
 * unchanged, so the adjudicated posture never silently drops a surviving gap.
 *
 * Exported and pure so the assembly is unit-testable without any AWS call.
 */
export function buildAdjudicatedGaps(
  findings: readonly Finding[],
  findingIds: readonly string[],
  remediatedGaps: ReadonlyArray<{
    findingId?: string;
    dimension: string;
    policyCitation: string;
    framework: string;
    remediation: Finding['remediation'];
  }>
): Finding[] {
  // Index remediation by findingId and by the identifying tuple.
  const byId = new Map<string, Finding['remediation']>();
  const byTuple = new Map<string, Finding['remediation']>();
  const tupleKey = (f: {
    framework: string;
    policyCitation: string;
    dimension: string;
  }) => `${f.framework}\n${f.policyCitation}\n${f.dimension}`;
  for (const rg of remediatedGaps) {
    if (rg.findingId !== undefined) byId.set(rg.findingId, rg.remediation);
    byTuple.set(tupleKey(rg), rg.remediation);
  }

  return findings.map((finding, i) => {
    const findingId = findingIds[i];
    const remediation =
      byId.get(findingId) ?? byTuple.get(tupleKey(finding));
    return remediation !== undefined ? { ...finding, remediation } : { ...finding };
  });
}

/** Findings excluded from verdict math but retained in review/audit records. */
const EXCLUDED_VISIBLE_STATES = new Set<Disposition['state']>([
  'not_applicable',
  'compensating_control',
]);

/**
 * Build the findings excluded from the active compliance posture.
 *
 * Not-applicable and compensating-control findings are omitted from verdict
 * math and grounding, while their decisions remain in the review and audit
 * records. Accepted-risk findings are deliberately absent from this collection:
 * they stay in the counted gaps with authority and expiry metadata. Dismissed
 * findings remain only in the immutable snapshot and review record.
 *
 * Exported and pure so the assembly is unit-testable without any AWS call.
 */
export function buildAdjudicatedExclusions(
  workingFindings: readonly Finding[],
  dispositionById: ReadonlyMap<string, Disposition>
): AdjudicatedExclusion[] {
  const exclusions: AdjudicatedExclusion[] = [];
  for (const finding of workingFindings) {
    const findingId = finding.findingId ?? deriveFindingId(finding);
    const disposition = dispositionById.get(findingId);
    if (disposition === undefined || !EXCLUDED_VISIBLE_STATES.has(disposition.state)) {
      continue;
    }
    exclusions.push({
      // Narrowed by the guard above to the excluded-but-visible states.
      state: disposition.state as AdjudicatedExclusion['state'],
      framework: finding.framework,
      dimension: finding.dimension,
      finding: finding.finding,
      policyCitation: finding.policyCitation,
      // Every non-`open` disposition carries a justification — the gate
      // (MissingJustificationError) already rejected any that did not, so this
      // is always present here. Fall back to an empty string defensively.
      justification: disposition.justification ?? '',
      ...(disposition.authorityRef !== undefined
        ? { authorityRef: disposition.authorityRef }
        : {}),
      ...(disposition.expiry !== undefined ? { expiry: disposition.expiry } : {}),
    });
  }
  return exclusions;
}
