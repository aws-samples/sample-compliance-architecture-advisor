/**
 * POST /api/pace/evaluations/{evaluationId}/override
 * (pace-review-and-adjudication task 7.3 — Override verdict, Requirement 6.3).
 *
 * Sets an explicit HEADLINE verdict with a REQUIRED justification, while the
 * raw and adjusted verdicts remain recorded UNDERNEATH it. The override is an
 * ADDITIONAL recorded headline — it never overwrites raw/adjusted and never
 * mutates the RESULTS gaps or the SNAPSHOT. It does NOT publish and does NOT
 * set `published`: publication still requires the approve gate (task 7.1). The
 * heavy lifting lives in the action layer (`lib/evaluation-actions.ts`).
 *
 * REQUEST BODY: { "verdict": "approved" | "conditionally_approved" |
 * "not_approved", "justification": "<non-empty>" } — `.strict()`, verdict
 * enum-validated, justification non-empty after trim.
 *
 * TRUST (compliance product):
 *   - The actor (`overriddenBy`) is the VERIFIED JWT `sub`, server-side. A
 *     body-supplied actor is IGNORED — the schema does not model it.
 *   - Reviewer-GROUP enforcement (task 11, Req 10.1/10.3): overriding the
 *     headline verdict is an adjudication action, so it requires the
 *     reviewer/approver Cognito group (`forge-pace-reviewer`), checked
 *     SERVER-SIDE against the verified JWT claims (`isReviewer`). A non-member
 *     gets 403; a missing JWT user gets 401.
 *
 * STATUS MAP: 401 missing user · 403 non-reviewer · 400 missing id / bad body /
 * missing justification · 404 not found · 500 unexpected · 200 the recorded
 * override. CORS via `corsHeaders`; offline-testable via the injectable `deps`
 * seam (`!22`).
 */

import { getUserId, isReviewer, REVIEWER_GROUP } from '../../lib/auth-claims.js';
import { APIGatewayProxyEvent, APIGatewayProxyResult } from 'aws-lambda';
import { Logger } from '@aws-lambda-powertools/logger';
import { z } from 'zod';
import { corsHeaders } from '../../lib/cors.js';
import {
  overrideVerdict,
  EvaluationNotFoundError,
  JustificationRequiredError,
  ReviewNotMutableError,
  type EvalActionContext,
} from '../../lib/evaluation-actions.js';

const logger = new Logger({ serviceName: 'override-verdict-handler' });

/**
 * Injectable seam (`!22` convention). The single action-layer call goes
 * through here so the handler is fully offline-testable.
 *
 * NOTE: the actor is NOT a dependency — it is sourced from the JWT inside the
 * handler and passed as `ctx.actor`, so no seam can inject a client actor.
 */
export const deps = {
  overrideVerdict,
};

/**
 * The request body. `verdict` is enum-validated against the canonical
 * vocabulary; `justification` is required and non-empty after trim. `.strict()`
 * rejects any unmodeled field — a client cannot smuggle `overriddenBy`/`actor`.
 */
const OverrideRequestSchema = z
  .object({
    verdict: z.enum(['approved', 'conditionally_approved', 'not_approved']),
    justification: z
      .string()
      .trim()
      .min(1, 'a justification is required to override the verdict')
      .max(4000),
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

  logger.info('Override verdict request', {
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
    // Overriding the verdict is a reviewer action (task 11, Req 10.1/10.3):
    // require the reviewer Cognito group, checked SERVER-SIDE against the
    // VERIFIED JWT claims — never a client decode.
    if (!isReviewer(event)) {
      logger.warn('Override rejected: caller is not a reviewer', {
        userId,
        requiredGroup: REVIEWER_GROUP,
      });
      return respond(403, origin, {
        error: `Forbidden - the ${REVIEWER_GROUP} role is required to override a verdict`,
      });
    }

    // --- Path param -------------------------------------------------------
    const evaluationId =
      event.pathParameters?.evaluationId ?? event.pathParameters?.id;
    if (!evaluationId) {
      return respond(400, origin, { error: 'Evaluation ID is required' });
    }

    // --- Body -------------------------------------------------------------
    let parsedBody: unknown;
    try {
      parsedBody = event.body ? JSON.parse(event.body) : undefined;
    } catch {
      return respond(400, origin, { error: 'Invalid JSON body' });
    }
    const parseResult = OverrideRequestSchema.safeParse(parsedBody);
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

    const result = await deps.overrideVerdict(evaluationId, ctx, {
      verdict: parseResult.data.verdict,
      justification: parseResult.data.justification,
    });

    return respond(200, origin, {
      evaluationId: result.evaluationId,
      overrideVerdict: result.overrideVerdict,
      overrideJustification: result.overrideJustification,
      overriddenBy: result.overriddenBy,
      overriddenAt: result.overriddenAt,
      raw: result.raw,
      adjusted: result.adjusted,
    });
  } catch (error) {
    if (error instanceof JustificationRequiredError) {
      return respond(400, origin, { error: error.message });
    }
    if (error instanceof ReviewNotMutableError) {
      return respond(409, origin, { error: error.message });
    }
    if (error instanceof EvaluationNotFoundError) {
      return respond(404, origin, { error: error.message });
    }
    logger.error('Error overriding verdict', { error });
    return respond(500, origin, { error: 'Internal server error' });
  }
};
