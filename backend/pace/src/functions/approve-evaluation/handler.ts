/**
 * POST /api/pace/evaluations/{evaluationId}/approve
 * (pace-review-and-adjudication task 7.1 — the approval gate, Requirements
 * 4.4 / 4.5 / 4.6 / 6.1; async-split fix #SPLIT).
 *
 * This is the ONLY endpoint that reaches the Knowledge Base. It approves an
 * evaluation, which gates on all-dispositioned + no-open-flags + separation of
 * duties, records the approver, then DISPATCHES the slow remediate+publish tail
 * to the `process-approval` worker Lambda and returns 202 immediately.
 *
 * WHY ASYNC (the 29s HTTP-timeout fix)
 * ------------------------------------
 * Approval was originally synchronous: it gated, recorded the approver, then
 * ran the remediation Bedrock call (minutes) and published — all inside the
 * HTTP request. The PACE HTTP API caps a request at 29s, so the client ALWAYS
 * got a 503 even when the Lambda ran to completion. This handler now mirrors
 * the shipped `start-evaluation → process-evaluation` async pattern:
 *   1. Run `approveEvaluation` SYNCHRONOUSLY — all gates run here, so a bad
 *      approve still gets its 409/403/400/404 IMMEDIATELY, before any dispatch.
 *   2. On gate success, fire-and-forget an `InvokeCommand` (InvocationType
 *      'Event') to the `process-approval` worker with only the evaluationId.
 *      The worker reloads the persisted approver and lifecycle state.
 *   3. Return 202 { evaluationId, reviewStatus: 'approving' }.
 *
 * TRUST (compliance product):
 *   - The approver (`actor`) is the VERIFIED JWT `sub`, server-side. A
 *     body-supplied approver/actor is IGNORED — the request has no body
 *     contract at all, so a client cannot attribute the approval to another
 *     user. The worker payload carries no identity; it reloads the persisted
 *     approver written by this gated path.
 *   - Separation of duties (task 11, Req 10.2): the approver MUST hold the
 *     reviewer/approver Cognito group (`forge-pace-reviewer`) AND must not be
 *     the evaluation's sole runner. The group is checked here at the handler
 *     (fast 403) AND the approver's verified groups are passed into the action
 *     layer, which re-enforces both the group and the runner≠approver rule
 *     server-side. A client-supplied group/actor is never trusted.
 *
 * GATE → STATUS MAP (all run synchronously, BEFORE the async dispatch):
 *   - missing JWT user                         → 401
 *   - caller not in reviewer group             → 403
 *   - missing evaluationId path param          → 400
 *   - evaluation / results not found           → 404
 *   - undispositioned findings                 → 409
 *   - unresolved follow-up flag                → 409
 *   - missing required justification           → 400
 *   - separation of duties (runner==approver
 *     or approver not a reviewer)              → 403
 *   - async-invoke dispatch failed             → 500 (the approval record is
 *     already written; the worker can be re-invoked — see note at the throw)
 *   - unexpected error                         → 500
 *   - success                                  → 202 { evaluationId,
 *                                                 reviewStatus: 'approving' }
 *
 * CORS via `corsHeaders`; offline-testable via the injectable `deps` seam (`!22`).
 */

import { getUserId, getGroups, isReviewer, REVIEWER_GROUP } from '../../lib/auth-claims.js';
import { APIGatewayProxyEvent, APIGatewayProxyResult } from 'aws-lambda';
import { Logger } from '@aws-lambda-powertools/logger';
import { LambdaClient, InvokeCommand } from '@aws-sdk/client-lambda';
import { corsHeaders } from '../../lib/cors.js';
import { STANDARD_CLIENT_CONFIG } from '../../lib/aws-client-config.js';
import {
  approveEvaluation,
  EvaluationNotFoundError,
  EvaluationResultsNotFoundError,
  UndispositionedFindingsError,
  UnresolvedFollowUpError,
  MissingJustificationError,
  ExpiredRiskAcceptanceError,
  SeparationOfDutiesError,
  NotReviewerError,
  InvalidApprovalStateError,
  type ApproveContext,
} from '../../lib/approval.js';

const logger = new Logger({ serviceName: 'approve-evaluation-handler' });

// The LambdaClient used to async-invoke the worker takes the STANDARD transport
// preset (#96): the downstream invoke is InvocationType 'Event', so this call
// only waits for Lambda to ACCEPT the payload, not for the minutes-long
// processing. (The ApproveEvalFn Lambda timeout itself stays on the long preset
// — see pace_compute.py — because this handler's module graph still reaches the
// heavy clients via approval.ts.)
const lambdaClient = new LambdaClient({
  region: process.env.AWS_REGION,
  ...STANDARD_CLIENT_CONFIG,
});

const PROCESS_APPROVAL_FUNCTION = process.env.PROCESS_APPROVAL_FUNCTION;
if (!PROCESS_APPROVAL_FUNCTION) {
  throw new Error('PROCESS_APPROVAL_FUNCTION environment variable is not set');
}

/**
 * Injectable seam (`!22` convention: no module mocking; tests overwrite the
 * properties of this object). The action-layer gate call and the async-invoke
 * go through here so the handler is fully offline-testable.
 *
 * NOTE: `approver` is NOT a dependency — it is sourced from the JWT inside the
 * handler and passed to the action layer as `ctx.actor`, so no seam can inject
 * a client actor.
 */
export const deps = {
  approveEvaluation,
  lambdaClient,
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

  logger.info('Approve evaluation request', {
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
    // Approving is the highest-privilege action (task 11, Req 10.1/10.2):
    // require the reviewer Cognito group, checked SERVER-SIDE against the
    // VERIFIED JWT claims. Fast-fail here with a clear 403; the action layer
    // ALSO re-enforces the group (defence in depth) and the runner≠approver
    // separation-of-duties rule.
    if (!isReviewer(event)) {
      logger.warn('Approval rejected: caller is not a reviewer', {
        userId,
        requiredGroup: REVIEWER_GROUP,
      });
      return respond(403, origin, {
        error: `Forbidden - the ${REVIEWER_GROUP} role is required to approve an evaluation`,
      });
    }

    // --- Path param -------------------------------------------------------
    const evaluationId =
      event.pathParameters?.evaluationId ?? event.pathParameters?.id;
    if (!evaluationId) {
      return respond(400, origin, { error: 'Evaluation ID is required' });
    }

    // --- Actor + groups are server-side, from the verified JWT — never the
    //     body. The action layer re-enforces the reviewer group over these
    //     verified groups (defence in depth) and the runner≠approver rule.
    const groups = getGroups(event);
    const ctx: ApproveContext = { actor: userId, groups };

    // --- SYNCHRONOUS GATE: load + all gates + record approver + audit +
    //     setReviewStatus('in_review'). A gate failure throws a typed error
    //     mapped to its 4xx below — BEFORE any async dispatch, so a bad
    //     approve never reaches the worker. ---------------------------------
    const gateResult = await deps.approveEvaluation(evaluationId, ctx);

    // --- DISPATCH the slow remediate+publish tail to the worker, async.
    // Fire-and-forget (InvocationType 'Event'): the worker receives only the
    // evaluation identifier. It reloads the persisted approver and lifecycle
    // state written by the gated path rather than trusting event identity.
    try {
      await deps.lambdaClient.send(
        new InvokeCommand({
          FunctionName: PROCESS_APPROVAL_FUNCTION,
          InvocationType: 'Event',
          Payload: Buffer.from(JSON.stringify({ evaluationId })),
        })
      );
    } catch (dispatchError) {
      // The approval record + audit event are already durably written and the
      // evaluation is at `in_review`; only the worker dispatch failed. Surface
      // a 500 so the client knows publication did not start. The worker is
      // idempotent and the approval is recorded, so a re-invoke (manual retry
      // of the approve call) safely resumes from `in_review` without
      // double-recording — a duplicate `published` delivery is a no-op.
      logger.error('Failed to dispatch process-approval worker', {
        evaluationId,
        error: dispatchError,
      });
      return respond(500, origin, {
        error: 'Approval recorded but publication could not be started; retry the approval',
      });
    }

    logger.info('Approval gated; process-approval worker dispatched', {
      evaluationId,
      approver: gateResult.approver,
    });

    // 202 Accepted: the gate passed and the publish tail is running async.
    return respond(202, origin, {
      evaluationId: gateResult.evaluationId,
      reviewStatus: 'approving',
      approver: gateResult.approver,
    });
  } catch (error) {
    // --- Gate errors → their status codes ---------------------------------
    if (
      error instanceof EvaluationNotFoundError ||
      error instanceof EvaluationResultsNotFoundError
    ) {
      return respond(404, origin, { error: error.message });
    }
    if (
      error instanceof UndispositionedFindingsError ||
      error instanceof UnresolvedFollowUpError ||
      error instanceof InvalidApprovalStateError ||
      error instanceof ExpiredRiskAcceptanceError
    ) {
      // Conflict: the evaluation is not in an approvable state yet.
      return respond(409, origin, { error: error.message });
    }
    if (error instanceof MissingJustificationError) {
      return respond(400, origin, { error: error.message });
    }
    if (
      error instanceof SeparationOfDutiesError ||
      error instanceof NotReviewerError
    ) {
      // Both are authorization failures for an authenticated caller → 403.
      return respond(403, origin, { error: error.message });
    }
    logger.error('Error approving evaluation', { error });
    return respond(500, origin, { error: 'Internal server error' });
  }
};
