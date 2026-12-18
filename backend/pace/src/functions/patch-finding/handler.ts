/**
 * PATCH /api/pace/evaluations/{evaluationId}/findings/{findingId}
 * (pace-review-and-adjudication task 5.2 — per-finding adjudication endpoint,
 * Requirements 5.1 / 5.2 / 5.6).
 *
 * Applies a reviewer's per-finding action (accept / edit / dismiss) to a single
 * finding within an evaluation, delegating the actual state change to the pure
 * adjudication action layer (`lib/adjudication.ts`).
 *
 * REQUEST SHAPE — a discriminated union on `action`:
 *   { "action": "accept" }
 *   { "action": "dismiss", "justification": "<non-empty>" }
 *   { "action": "edit", "edit": { finding?, severity?, framework?,
 *       policyCitation?, dimension?, isMitigatable?, hardStopReason? },
 *       "justification"?: "<...>" }
 *
 *   { "action": "not_applicable", "justification": "<non-empty>" }
 *   { "action": "risk_accepted", "justification": "<non-empty>",
 *       "authorityRef": "<approving authority>", "expiry": "<future ISO date>" }
 *   { "action": "compensating_control", "justification": "<control description>" }
 *
 * The discriminator is deliberately EXTENSIBLE: task 5.3 added
 * `not_applicable` / `risk_accepted` / `compensating_control` and task 5.4
 * added `flag` / `unflag` (each calling a new verb in the action layer) — no
 * rewrite of this handler's structure was needed.
 *
 * TRUST (compliance product):
 *   - The actor (`decidedBy`) is taken from the VERIFIED JWT `sub` server-side
 *     and passed into the action layer as `ctx.actor`. A `decidedBy` (or any
 *     actor field) in the request BODY is IGNORED — the request schema does not
 *     even model it, so a client cannot attribute a decision to another user.
 *   - Reviewer-GROUP enforcement (task 11, Req 10.1/10.3): adjudicating a
 *     finding requires the caller to be in the reviewer/approver Cognito group
 *     (`forge-pace-reviewer`), checked SERVER-SIDE against the verified JWT
 *     claims (`isReviewer`). An authenticated caller who lacks the role gets
 *     403 (design: "Edit/disposition by a non-reviewer → rejected"); a missing
 *     JWT user still gets 401.
 *
 * Error shape matches the sibling handlers (get-evaluation-results,
 * delete-evaluation): 401 missing user, 403 non-reviewer, 400 missing id /
 * bad body, 404 not found, try/catch → 500. CORS via `corsHeaders`.
 */

import { getUserId, isReviewer, REVIEWER_GROUP } from '../../lib/auth-claims.js';
import { APIGatewayProxyEvent, APIGatewayProxyResult } from 'aws-lambda';
import { Logger } from '@aws-lambda-powertools/logger';
import { z } from 'zod';
import { corsHeaders } from '../../lib/cors.js';
import { getEvaluationResults } from '../../lib/dynamo-client.js';
import { deriveFindingId } from '../../lib/finding-id.js';
import { isFutureRiskAcceptanceExpiry } from '../../lib/analysis-schema.js';
import {
  acceptFinding,
  dismissFinding,
  applyFindingEdit,
  markNotApplicable,
  acceptRisk,
  markCompensatingControl,
  flagFinding,
  unflagFinding,
  FindingNotFoundError,
  EvaluationResultsNotFoundError,
  JustificationRequiredError,
  InvalidRiskAcceptanceError,
  ReviewNotMutableError,
  ConcurrentReviewMutationError,
  type ActionContext,
} from '../../lib/adjudication.js';

const logger = new Logger({ serviceName: 'patch-finding-handler' });

/**
 * Injectable seam (`!22` convention: no module mocking; tests overwrite the
 * properties of this object). The three verbs plus the existence check go
 * through here so the handler is fully offline-testable.
 *
 * NOTE: `decidedBy` is NOT a dependency — it is sourced from the JWT inside the
 * handler and passed to the verbs as `ctx.actor`, so no seam can inject a
 * client actor.
 */
export const deps = {
  getEvaluationResults,
  acceptFinding,
  dismissFinding,
  applyFindingEdit,
  markNotApplicable,
  acceptRisk,
  markCompensatingControl,
  flagFinding,
  unflagFinding,
};

/**
 * The editable finding fields (Req 5.2: wording, severity, framework, citation,
 * mitigatability, plus the dimension). `.strict()` rejects unknown keys so a
 * client can't smuggle e.g. `decidedBy` or `findingId` through the edit object.
 * At least one field must be present — an empty edit is a client error.
 */
const FindingEditSchema = z
  .object({
    dimension: z.string().trim().min(1).max(200).optional(),
    finding: z.string().trim().min(10).max(4000).optional(),
    policyCitation: z.string().trim().min(1).max(500).optional(),
    framework: z.string().trim().min(1).max(200).optional(),
    severity: z.enum(['critical', 'high', 'medium', 'low']).optional(),
    isMitigatable: z.boolean().optional(),
    hardStopReason: z.string().trim().max(2000).optional(),
  })
  .strict()
  .refine((e) => Object.keys(e).length > 0, {
    message: 'edit must change at least one field',
  });

/**
 * The request body — a discriminated union on `action`.
 *
 * `.strict()` on each member means a client-supplied `decidedBy` (or any other
 * unmodeled field, e.g. `actor`) is REJECTED, not silently accepted — the actor
 * can only come from the verified JWT. Extend this union in 5.3/5.4 by adding
 * new discriminator members.
 */
const PatchFindingRequestSchema = z.discriminatedUnion('action', [
  z.object({ action: z.literal('accept') }).strict(),
  z
    .object({
      action: z.literal('dismiss'),
      // Non-empty enforced after trim, mirroring the disposition schema rule.
      justification: z.string().trim().min(1, 'justification is required to dismiss')
        .max(4000),
    })
    .strict(),
  z
    .object({
      action: z.literal('edit'),
      edit: FindingEditSchema,
      justification: z.string().trim().min(1).max(4000).optional(),
    })
    .strict(),
  // --- task 5.3: excluded-but-visible dispositions ----------------------
  // Each requires a non-empty justification and is `.strict()` so a client
  // cannot smuggle `decidedBy`/`state`/etc. through the body — the actor is
  // always the verified JWT sub.
  z
    .object({
      action: z.literal('not_applicable'),
      justification: z
        .string()
        .trim()
        .min(1, 'justification is required to mark not applicable')
        .max(4000),
    })
    .strict(),
  z
    .object({
      action: z.literal('risk_accepted'),
      justification: z
        .string()
        .trim()
        .min(1, 'justification is required to accept risk')
        .max(4000),
      // Accepted risk must identify the authority and a future expiration.
      authorityRef: z.string().trim().min(1).max(500),
      expiry: z
        .string()
        .trim()
        .min(1)
        .max(35)
        .refine((s) => isFutureRiskAcceptanceExpiry(s), {
          message: 'expiry must be a valid future ISO date or UTC timestamp',
        }),
    })
    .strict(),
  z
    .object({
      action: z.literal('compensating_control'),
      // The justification carries the description of the control (design 5.5).
      justification: z
        .string()
        .trim()
        .min(1, 'a description of the compensating control is required')
        .max(4000),
    })
    .strict(),
  // --- task 5.4: flag-for-follow-up -------------------------------------
  // Flag stays `open` (still counted) and sets followUp=true; unflag clears
  // it. A flag's justification/note is OPTIONAL (state is `open`, which needs
  // none). `.strict()` so a client cannot smuggle `decidedBy`/`followUp`/etc.
  z
    .object({
      action: z.literal('flag'),
      // Optional note — a flag is "unsure — look again", not a recorded
      // exclusion decision, so no justification is required.
      justification: z.string().trim().min(1).max(4000).optional(),
    })
    .strict(),
  z.object({ action: z.literal('unflag') }).strict(),
]);

type PatchFindingRequest = z.infer<typeof PatchFindingRequestSchema>;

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

  logger.info('Patch finding request', {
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
    // Adjudicating a finding is a reviewer action (task 11, Req 10.1/10.3):
    // require membership in the reviewer Cognito group, checked SERVER-SIDE
    // against the VERIFIED JWT claims — never a client decode. An
    // authenticated caller lacking the role is 403 (not 401): they are
    // authenticated but not authorized (design: non-reviewer disposition →
    // rejected).
    if (!isReviewer(event)) {
      logger.warn('Adjudication rejected: caller is not a reviewer', {
        userId,
        requiredGroup: REVIEWER_GROUP,
      });
      return respond(403, origin, {
        error: `Forbidden - the ${REVIEWER_GROUP} role is required to adjudicate a finding`,
      });
    }

    // --- Path params ------------------------------------------------------
    const evaluationId =
      event.pathParameters?.evaluationId ?? event.pathParameters?.id;
    if (!evaluationId) {
      return respond(400, origin, { error: 'Evaluation ID is required' });
    }
    const findingId = event.pathParameters?.findingId;
    if (!findingId) {
      return respond(400, origin, { error: 'Finding ID is required' });
    }

    // --- Body -------------------------------------------------------------
    let parsedBody: unknown;
    try {
      parsedBody = event.body ? JSON.parse(event.body) : undefined;
    } catch {
      return respond(400, origin, { error: 'Invalid JSON body' });
    }

    const parseResult = PatchFindingRequestSchema.safeParse(parsedBody);
    if (!parseResult.success) {
      return respond(400, origin, {
        error: 'Invalid request',
        details: parseResult.error.issues.map((i) => ({
          path: i.path.join('.'),
          message: i.message,
        })),
      });
    }
    const request: PatchFindingRequest = parseResult.data;

    // --- 404: the evaluation/finding must exist ---------------------------
    // The finding must live in the current RESULTS. accept/dismiss only touch a
    // disposition (they don't read RESULTS), so we assert existence here
    // uniformly; edit re-checks inside the action layer and throws
    // FindingNotFoundError, handled below.
    const results = await deps.getEvaluationResults(evaluationId);
    if (!results) {
      return respond(404, origin, { error: 'Evaluation not found' });
    }
    // Match by the stored stamp OR by re-derived id (gaps aren't guaranteed
    // to carry a persisted findingId; the id is derived server-side anyway).
    const findingExists = results.gaps.some(
      (g) => g.findingId === findingId || deriveFindingId(g) === findingId
    );
    if (!findingExists) {
      return respond(404, origin, { error: 'Finding not found' });
    }

    // --- Actor is server-side, from the verified JWT — never the body -----
    const ctx: ActionContext = { actor: userId };

    // --- Dispatch on the discriminator ------------------------------------
    switch (request.action) {
      case 'accept': {
        const disposition = await deps.acceptFinding(evaluationId, findingId, ctx);
        return respond(200, origin, { evaluationId, findingId, disposition });
      }
      case 'dismiss': {
        const disposition = await deps.dismissFinding(
          evaluationId,
          findingId,
          request.justification,
          ctx
        );
        return respond(200, origin, { evaluationId, findingId, disposition });
      }
      case 'edit': {
        const result = await deps.applyFindingEdit(
          evaluationId,
          findingId,
          request.edit,
          ctx,
          request.justification !== undefined
            ? { justification: request.justification }
            : undefined
        );
        return respond(200, origin, {
          evaluationId,
          findingId: result.findingId,
          editedFindingId: result.editedFindingId,
          disposition: result.disposition,
        });
      }
      case 'not_applicable': {
        const disposition = await deps.markNotApplicable(
          evaluationId,
          findingId,
          request.justification,
          ctx
        );
        return respond(200, origin, { evaluationId, findingId, disposition });
      }
      case 'risk_accepted': {
        const disposition = await deps.acceptRisk(
          evaluationId,
          findingId,
          request.justification,
          ctx,
          { authorityRef: request.authorityRef, expiry: request.expiry }
        );
        return respond(200, origin, { evaluationId, findingId, disposition });
      }
      case 'compensating_control': {
        const disposition = await deps.markCompensatingControl(
          evaluationId,
          findingId,
          request.justification,
          ctx
        );
        return respond(200, origin, { evaluationId, findingId, disposition });
      }
      case 'flag': {
        const disposition = await deps.flagFinding(
          evaluationId,
          findingId,
          ctx,
          request.justification !== undefined
            ? { justification: request.justification }
            : undefined
        );
        return respond(200, origin, { evaluationId, findingId, disposition });
      }
      case 'unflag': {
        const disposition = await deps.unflagFinding(evaluationId, findingId, ctx);
        return respond(200, origin, { evaluationId, findingId, disposition });
      }
    }
  } catch (error) {
    if (
      error instanceof JustificationRequiredError ||
      error instanceof InvalidRiskAcceptanceError
    ) {
      return respond(400, origin, { error: error.message });
    }
    if (
      error instanceof ReviewNotMutableError ||
      error instanceof ConcurrentReviewMutationError
    ) {
      return respond(409, origin, { error: error.message });
    }
    if (
      error instanceof FindingNotFoundError ||
      error instanceof EvaluationResultsNotFoundError
    ) {
      return respond(404, origin, { error: error.message });
    }
    logger.error('Error patching finding', { error });
    return respond(500, origin, { error: 'Internal server error' });
  }
};
