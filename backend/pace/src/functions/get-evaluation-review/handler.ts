/**
 * GET /api/pace/evaluations/{evaluationId}/review
 * (pace-review-and-adjudication task 6 — the review read path, Requirements
 * 8.2 / 8.3).
 *
 * Returns everything the review view needs to render the raw-vs-adjusted
 * posture for one evaluation:
 *   - `raw`       — the per-framework verdict matrix over the IMMUTABLE
 *                   snapshot (the AI's original findings, no dispositions);
 *   - `adjusted`  — the per-framework verdict matrix over the WORKING findings,
 *                   counting only those left `open` after review;
 *   - `findings`  — the working findings, each paired with its disposition (or
 *                   `null` if un-adjudicated) so task 9's UI can show the
 *                   per-finding action state alongside the matrices.
 *   - `unmatchedDispositions` — prior dispositions whose finding did NOT recur
 *                   in the current finding set (re-evaluation, task 12 / Req
 *                   11.2). These are surfaced for re-review rather than
 *                   silently dropped or blindly re-applied. Empty on a first
 *                   run; populated after a re-run whose finding set changed.
 *   - `hasUnmatchedForReview` — convenience boolean the UI uses to flag that
 *                   unattached prior decisions need re-review.
 *
 * RE-EVALUATION (task 12, Req 11.1 / 11.2). Prior dispositions survive a re-run
 * (send-back retains them; a fresh assessment rewrites RESULTS/SNAPSHOT but
 * never deletes dispositions), keyed by their ORIGINAL stable finding id.
 * Because dispositions bind by id, a prior decision whose finding recurred
 * re-attaches automatically here (it appears in `findings[].disposition`) —
 * that IS Req 11.1. A prior decision whose finding did NOT recur would
 * otherwise be invisible; `partitionReattachment` finds those and this handler
 * returns them as `unmatchedDispositions` so a reviewer re-adjudicates them
 * (Req 11.2). Req 11.3 (the prior published assessment persists until re-run
 * approval) is structural: publication happens ONLY from the approval gate, and
 * this read path never publishes.
 *
 * The matrices are computed by the PURE layer (`lib/adjusted-verdict.ts`);
 * this handler only does the DynamoDB reads and stitches the result. Raw comes
 * from the snapshot, adjusted from working results + dispositions, so an edit
 * or a disposition can never perturb the raw matrix (Req 8.2).
 *
 * SCOPE: this is read-only. It does NOT mutate dispositions (that is
 * patch-finding, task 5), and it does NOT approve / override / publish
 * (tasks 7 / 10). It exposes raw+adjusted; nothing more.
 *
 * AUTHZ: the review read is part of adjudication — it exposes the
 * raw-vs-adjusted posture and per-finding dispositions that only a reviewer
 * acts on — so it requires the reviewer/approver Cognito group
 * (`forge-pace-reviewer`), checked SERVER-SIDE against the verified JWT claims
 * (task 11, Req 10.1/10.3). This is the spec-faithful choice: the design gates
 * "all adjudication authorization" to the reviewer role, and the review view is
 * the adjudication surface. A non-member gets 403; a missing JWT user gets 401.
 *
 * Error shape matches the siblings (get-evaluation-results, patch-finding):
 * 401 missing user, 403 non-reviewer, 400 missing id, 404 not found,
 * try/catch → 500. CORS via `corsHeaders`. Offline-testable via the injectable
 * `deps` seam (`!22`).
 */

import { getUserId, isReviewer, REVIEWER_GROUP } from '../../lib/auth-claims.js';
import { APIGatewayProxyEvent, APIGatewayProxyResult } from 'aws-lambda';
import { Logger } from '@aws-lambda-powertools/logger';
import { corsHeaders } from '../../lib/cors.js';
import {
  getEvaluationStatus,
  getEvaluationResults,
  getOriginalSnapshot,
  listDispositions,
  getReviewStatus,
} from '../../lib/dynamo-client.js';
import { deriveFindingId } from '../../lib/finding-id.js';
import {
  computeReviewMatrices,
  type AdjustableFinding,
  type FindingDisposition,
} from '../../lib/adjusted-verdict.js';
import { reconstructReviewFindings } from '../../lib/review-record.js';
import { partitionReattachment } from '../../lib/re-evaluation.js';

const logger = new Logger({ serviceName: 'get-evaluation-review-handler' });

/**
 * Injectable seam (`!22` convention: no module mocking; tests overwrite the
 * properties of this object). All four DynamoDB reads go through here so the
 * handler is fully offline-testable.
 */
export const deps = {
  getEvaluationStatus,
  getEvaluationResults,
  getOriginalSnapshot,
  listDispositions,
  getReviewStatus,
};

function respond(
  statusCode: number,
  origin: string | undefined,
  body: unknown
): APIGatewayProxyResult {
  return {
    statusCode,
    headers: corsHeaders(origin),
    body: JSON.stringify(body),
  };
}

export const handler = async (
  event: APIGatewayProxyEvent
): Promise<APIGatewayProxyResult> => {
  const origin = event.headers?.origin || event.headers?.Origin;

  logger.info('Get evaluation review request', {
    path: event.path,
    method: event.httpMethod,
    pathParameters: event.pathParameters,
  });

  try {
    // --- AuthN: a valid JWT user is required (401 otherwise) --------------
    const userId = getUserId(event);
    if (!userId) {
      logger.warn('Missing user ID from JWT claims');
      return respond(401, origin, { error: 'Unauthorized - missing user ID' });
    }

    // --- AuthZ: the reviewer/approver role is required (403 otherwise) -----
    // The review read is the adjudication surface (task 11, Req 10.1/10.3):
    // require the reviewer Cognito group, checked SERVER-SIDE against the
    // VERIFIED JWT claims — never a client decode.
    if (!isReviewer(event)) {
      logger.warn('Review read rejected: caller is not a reviewer', {
        userId,
        requiredGroup: REVIEWER_GROUP,
      });
      return respond(403, origin, {
        error: `Forbidden - the ${REVIEWER_GROUP} role is required to view an evaluation review`,
      });
    }

    // --- Path param -------------------------------------------------------
    const evaluationId =
      event.pathParameters?.evaluationId ?? event.pathParameters?.id;
    if (!evaluationId) {
      return respond(400, origin, { error: 'Evaluation ID is required' });
    }

    // --- 404: the evaluation must exist -----------------------------------
    const status = await deps.getEvaluationStatus(evaluationId);
    if (!status) {
      logger.info('Evaluation not found', { evaluationId });
      return respond(404, origin, { error: 'Evaluation not found' });
    }

    // --- Load raw (snapshot), working results, and dispositions -----------
    // Raw = the immutable snapshot (AI original); adjusted = working results +
    // dispositions. Kept as SEPARATE inputs so raw cannot be perturbed by an
    // edit/disposition (Req 8.2).
    const [snapshot, workingResults, dispositionRecords, reviewStatus] =
      await Promise.all([
        deps.getOriginalSnapshot(evaluationId),
        deps.getEvaluationResults(evaluationId),
        deps.listDispositions(evaluationId),
        deps.getReviewStatus(evaluationId),
      ]);

    // The working results are the current findings under review; without them
    // there is nothing to review yet.
    if (!workingResults) {
      logger.info('Evaluation results not found', { evaluationId });
      return respond(404, origin, { error: 'Evaluation results not found' });
    }

    // Raw findings come from the snapshot when present; if no snapshot was
    // written (older evaluation), fall back to the working results as the raw
    // baseline so the matrix is still computable. The snapshot is the correct
    // source whenever it exists.
    const rawFindings: AdjustableFinding[] =
      (snapshot?.gaps ?? workingResults.gaps) as AdjustableFinding[];

    const dispositions: FindingDisposition[] = dispositionRecords.map((r) => ({
      findingId: r.findingId,
      disposition: r.disposition,
    }));

    // Reconstruct the complete review record from counted RESULTS gaps plus
    // dispositioned findings recovered from the immutable snapshot. Current
    // publications retain accepted risk in RESULTS; recovery also supports
    // legacy open-only publications. N/A, compensating-control, and dismissed
    // decisions remain visible for audit but are excluded by verdict math.
    // Binding and de-duplication use stable findingId, so this is a no-op for
    // findings already present.
    const workingFindings = reconstructReviewFindings({
      resultsGaps: workingResults.gaps as AdjustableFinding[],
      snapshotGaps: (snapshot?.gaps ?? []) as AdjustableFinding[],
      dispositions: dispositionRecords,
    });

    const { raw, adjusted } = computeReviewMatrices({
      rawFindings,
      workingFindings,
      dispositions,
    });

    // Pair each working finding with its disposition BY stable id (null when
    // un-adjudicated), so the UI renders per-finding action state next to the
    // matrices. Binding is by id, never by array position.
    const dispositionById = new Map(
      dispositions.map((d) => [d.findingId, d.disposition])
    );
    const findings = workingFindings.map((f) => {
      const findingId = f.findingId ?? deriveFindingId(f);
      return {
        ...f,
        findingId,
        disposition: dispositionById.get(findingId) ?? null,
      };
    });

    // Re-evaluation (task 12, Req 11.2): partition the PRIOR dispositions
    // against the CURRENT finding set. Matched dispositions already re-attach
    // by id (surfaced above in `findings[].disposition`, Req 11.1); the
    // `unmatched` set is what would otherwise be invisible — a prior human
    // decision whose finding did not recur. Surface it for re-review rather
    // than discard it silently or apply it to a different finding. Binding is
    // by stable id throughout, so nothing is mis-bound.
    const reattachment = partitionReattachment(dispositionRecords, workingFindings);
    const unmatchedDispositions = reattachment.unmatched;

    const response = {
      evaluationId,
      // Read from the dedicated `reviewStatus` reader: `getEvaluationStatus`
      // projects only the assessment-phase fields and never includes
      // `reviewStatus`, so sourcing it from there was always null.
      reviewStatus,
      serviceName: status.serviceName,
      raw,
      adjusted,
      findings,
      // Prior decisions whose finding did not recur — surfaced for re-review
      // (never discarded, never blindly re-applied).
      unmatchedDispositions,
      hasUnmatchedForReview: unmatchedDispositions.length > 0,
    };

    logger.info('Evaluation review retrieved', {
      evaluationId,
      frameworkCount: Object.keys(adjusted).length,
      findingCount: findings.length,
      dispositionCount: dispositions.length,
      unmatchedCount: unmatchedDispositions.length,
      snapshotPresent: snapshot !== null,
    });

    return respond(200, origin, response);
  } catch (error) {
    logger.error('Error getting evaluation review', { error });
    return respond(500, origin, { error: 'Internal server error' });
  }
};
