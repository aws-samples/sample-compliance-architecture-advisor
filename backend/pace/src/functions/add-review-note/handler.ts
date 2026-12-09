/**
 * POST /api/pace/evaluations/{evaluationId}/note
 * (pace-review-and-adjudication task 7.4 — Add review note, Requirement 6.4).
 *
 * Appends session-level documentation to the REVIEW session with the author +
 * a timestamp. It has NO effect on any verdict, finding, disposition, or
 * lifecycle state — pure documentation. The heavy lifting lives in the action
 * layer (`lib/evaluation-actions.ts`).
 *
 * REQUEST BODY: { "note": "<non-empty>" } — `.strict()`, non-empty after trim.
 *
 * TRUST (compliance product):
 *   - The note author is the VERIFIED JWT `sub`, server-side. A body-supplied
 *     author is IGNORED — the schema does not model it.
 *   - Reviewer-GROUP enforcement (task 11, Req 10.1/10.3): a review note is a
 *     session-level adjudication action, so it requires the reviewer/approver
 *     Cognito group (`forge-pace-reviewer`), checked SERVER-SIDE against the
 *     verified JWT claims (`isReviewer`). A non-member gets 403; a missing JWT
 *     user gets 401.
 *
 * STATUS MAP: 401 missing user · 403 non-reviewer · 400 missing id / bad body /
 * empty note · 404 not found · 500 unexpected · 200 { evaluationId, note }.
 * CORS via `corsHeaders`; offline-testable via the injectable `deps` seam
 * (`!22`).
 */

import { getUserId, isReviewer, REVIEWER_GROUP } from '../../lib/auth-claims.js';
import { APIGatewayProxyEvent, APIGatewayProxyResult } from 'aws-lambda';
import { Logger } from '@aws-lambda-powertools/logger';
import { z } from 'zod';
import { corsHeaders } from '../../lib/cors.js';
import {
  addReviewNote,
  EvaluationNotFoundError,
  EmptyNoteError,
  ReviewNotMutableError,
  type EvalActionContext,
} from '../../lib/evaluation-actions.js';

const logger = new Logger({ serviceName: 'add-review-note-handler' });

/**
 * Injectable seam (`!22` convention). The single action-layer call goes
 * through here so the handler is fully offline-testable.
 *
 * NOTE: the author is NOT a dependency — it is sourced from the JWT inside the
 * handler and passed as `ctx.actor`, so no seam can inject a client author.
 */
export const deps = {
  addReviewNote,
};

/**
 * The request body. `note` is required and non-empty after trim. `.strict()`
 * rejects any unmodeled field — a client cannot smuggle `author`/`actor`.
 */
const AddNoteRequestSchema = z
  .object({
    note: z.string().trim().min(1, 'a non-empty note is required').max(4000),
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

  logger.info('Add review note request', {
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
    // A review note is a reviewer action (task 11, Req 10.1/10.3): require the
    // reviewer Cognito group, checked SERVER-SIDE against the VERIFIED JWT
    // claims — never a client decode.
    if (!isReviewer(event)) {
      logger.warn('Add-note rejected: caller is not a reviewer', {
        userId,
        requiredGroup: REVIEWER_GROUP,
      });
      return respond(403, origin, {
        error: `Forbidden - the ${REVIEWER_GROUP} role is required to add a review note`,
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
    const parseResult = AddNoteRequestSchema.safeParse(parsedBody);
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

    const result = await deps.addReviewNote(evaluationId, ctx, {
      note: parseResult.data.note,
    });

    return respond(200, origin, {
      evaluationId: result.evaluationId,
      note: result.note,
    });
  } catch (error) {
    if (error instanceof EmptyNoteError) {
      return respond(400, origin, { error: error.message });
    }
    if (error instanceof ReviewNotMutableError) {
      return respond(409, origin, { error: error.message });
    }
    if (error instanceof EvaluationNotFoundError) {
      return respond(404, origin, { error: error.message });
    }
    logger.error('Error adding review note', { error });
    return respond(500, origin, { error: 'Internal server error' });
  }
};
