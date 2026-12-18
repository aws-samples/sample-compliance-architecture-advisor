/**
 * POST /api/pace/evaluations/{evaluationId}/send-back
 * (pace-review-and-adjudication task 7.2 — Send Back, Requirements 6.2 / 6.5).
 *
 * Returns the whole evaluation for a fresh assessment WITHOUT publishing,
 * retaining the record and its full review history. This is DISTINCT from the
 * per-finding Reject / dismiss action (which lives on
 * `PATCH .../findings/{findingId}`): send back moves the LIFECYCLE to
 * `rejected` and retains everything — it never deletes. The heavy lifting lives
 * in the action layer (`lib/evaluation-actions.ts`); this handler does auth,
 * path/body validation, and the error → HTTP-status mapping.
 *
 * REQUEST BODY (optional): { "reason"?: "<free text>" } — `.strict()`, so a
 * client cannot smuggle an actor field. An absent/empty body is fine.
 *
 * TRUST (compliance product):
 *   - The actor (`sentBackBy`) is the VERIFIED JWT `sub`, server-side. A
 *     body-supplied actor is IGNORED — the schema does not model it.
 *   - Reviewer-GROUP enforcement (task 11, Req 10.1/10.3): sending an
 *     evaluation back is an adjudication action, so it requires the
 *     reviewer/approver Cognito group (`forge-pace-reviewer`), checked
 *     SERVER-SIDE against the verified JWT claims (`isReviewer`). A non-member
 *     authenticated caller gets 403; a missing JWT user gets 401.
 *
 * STATUS MAP: 401 missing user · 403 non-reviewer · 400 missing id / bad body ·
 * 404 not found · 500 unexpected · 200 { evaluationId, reviewStatus:
 * 'rejected' }. CORS via `corsHeaders`; offline-testable via the injectable
 * `deps` seam (`!22`).
 */

import { getUserId, isReviewer, REVIEWER_GROUP } from '../../lib/auth-claims.js';
import { APIGatewayProxyEvent, APIGatewayProxyResult } from 'aws-lambda';
import { Logger } from '@aws-lambda-powertools/logger';
import { z } from 'zod';
import { corsHeaders } from '../../lib/cors.js';
import {
  sendBackEvaluation,
  EvaluationNotFoundError,
  ReviewNotMutableError,
  type EvalActionContext,
} from '../../lib/evaluation-actions.js';

const logger = new Logger({ serviceName: 'send-back-evaluation-handler' });

/**
 * Injectable seam (`!22` convention). The single action-layer call goes
 * through here so the handler is fully offline-testable.
 *
 * NOTE: the actor is NOT a dependency — it is sourced from the JWT inside the
 * handler and passed as `ctx.actor`, so no seam can inject a client actor.
 */
export const deps = {
  sendBackEvaluation,
};

/**
 * The (optional) request body. `.strict()` rejects any unmodeled field — a
 * client cannot smuggle `sentBackBy`/`actor`. `reason` is optional free text.
 */
const SendBackRequestSchema = z
  .object({
    reason: z.string().trim().min(1).max(4000).optional(),
  })
  .strict();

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

  logger.info('Send-back evaluation request', {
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
    // Send Back is an adjudication action (task 11, Req 10.1/10.3): require
    // the reviewer Cognito group, checked SERVER-SIDE against the VERIFIED
    // JWT claims — never a client decode.
    if (!isReviewer(event)) {
      logger.warn('Send-back rejected: caller is not a reviewer', {
        userId,
        requiredGroup: REVIEWER_GROUP,
      });
      return respond(403, origin, {
        error: `Forbidden - the ${REVIEWER_GROUP} role is required to send back an evaluation`,
      });
    }

    // --- Path param -------------------------------------------------------
    const evaluationId =
      event.pathParameters?.evaluationId ?? event.pathParameters?.id;
    if (!evaluationId) {
      return respond(400, origin, { error: 'Evaluation ID is required' });
    }

    // --- Body (optional) --------------------------------------------------
    let parsedBody: unknown;
    try {
      parsedBody = event.body ? JSON.parse(event.body) : {};
    } catch {
      return respond(400, origin, { error: 'Invalid JSON body' });
    }
    const parseResult = SendBackRequestSchema.safeParse(parsedBody);
    if (!parseResult.success) {
      return respond(400, origin, {
        error: 'Invalid request',
        details: parseResult.error.issues.map((i) => ({
          path: i.path.join('.'),
          message: i.message,
        })),
      });
    }

    // --- Actor is server-side, from the verified JWT — never the body -----
    const ctx: EvalActionContext = { actor: userId };

    const result = await deps.sendBackEvaluation(
      evaluationId,
      ctx,
      parseResult.data.reason !== undefined
        ? { reason: parseResult.data.reason }
        : undefined
    );

    return respond(200, origin, {
      evaluationId: result.evaluationId,
      reviewStatus: result.reviewStatus,
    });
  } catch (error) {
    if (error instanceof ReviewNotMutableError) {
      return respond(409, origin, { error: error.message });
    }
    if (error instanceof EvaluationNotFoundError) {
      return respond(404, origin, { error: error.message });
    }
    logger.error('Error sending back evaluation', { error });
    return respond(500, origin, { error: 'Internal server error' });
  }
};
