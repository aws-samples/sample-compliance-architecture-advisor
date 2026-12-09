/**
 * GET /api/pace/evaluations/{evaluationId}/audit-trail
 * (pace-review-and-adjudication task 8.5 — the portable audit-trail export,
 * Requirement 7.8).
 *
 * WHAT THIS IS
 * ------------
 * The single, self-contained "assessment package" artifact for one evaluation.
 * An auditor asks for the adjudication trail and gets back — in ONE response —
 * all four layers Req 7.8 requires, so the record can be read or archived
 * without any further API round-trip:
 *
 *   1. `originalSnapshot` — the IMMUTABLE raw AI output preserved at assessment
 *      time (`getOriginalSnapshot`). The as-generated baseline. `null` for an
 *      older evaluation that predates the snapshot (still 200; see
 *      `snapshotPresent`).
 *   2. `auditEvents`      — the FULL append-only event log in chronological
 *      order (`listAuditEvents`, task 8.2): every action, its actor, timestamp,
 *      finding id, and before/after — the ordered decision history, not just
 *      the final state.
 *   3. `dispositions`     — the FINAL per-finding dispositions
 *      (`listDispositions`), each carrying its justification and, for a
 *      `risk_accepted`/waiver, its `authorityRef` + `expiry`, plus
 *      `decidedBy`/`decidedAt` — the final call on each finding and on whose
 *      authority.
 *   4. `verdicts`         — BOTH the `raw` and `adjusted` per-framework matrices
 *      (via `computeReviewMatrices` over the snapshot's raw findings + the
 *      working findings + the dispositions), plus the `override` headline when
 *      one exists — the AI's original posture and the organization's
 *      adjudicated posture, side by side.
 *
 * Alongside those four layers the artifact carries separate `assessment` and
 * `session` lifecycle summaries. `assessment` identifies the verified runner
 * and its assessment state; `session` identifies the reviewer/approver and
 * terminal review state. Keeping the two axes separate lets a portable export
 * demonstrate separation of duties without presenting `pending_review` as the
 * final publication state.
 *
 * READ-ONLY / TAMPER-EVIDENCE
 * ---------------------------
 * This handler assembles from existing readers and NEVER writes. It does not
 * recompute or mutate anything: the snapshot, the events, and the dispositions
 * are presented exactly as stored. The append-only / tamper-evidence guarantee
 * (task 8.3) is what lets the export vouch that they cannot have been silently
 * altered — the export merely reports them.
 *
 * The raw and adjusted matrices ARE computed here (a pure function over stored
 * inputs), because a matrix is a derived view of the stored findings +
 * dispositions, not a mutation of anything — exactly as the review read path
 * (task 6) computes them. Nothing is persisted.
 *
 * AUTHZ
 * -----
 * The export is a reviewer/approver-role read (task 8.5, "reviewer/approver
 * role"). Task 11 (Req 10.1/10.3) enforces it: the reviewer/approver Cognito
 * group (`forge-pace-reviewer`) is required, checked SERVER-SIDE against the
 * verified JWT claims (`isReviewer`). A non-member gets 403; a missing JWT
 * user gets 401.
 *
 * Error shape matches the siblings: 401 missing user, 403 non-reviewer,
 * 400 missing id, 404 not found, try/catch → 500. CORS via `corsHeaders`.
 * Offline-testable via the injectable `deps` seam (`!22`).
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
  listAuditEvents,
  getReviewSession,
  getReviewStatus,
} from '../../lib/dynamo-client.js';
import {
  computeReviewMatrices,
  type AdjustableFinding,
  type FindingDisposition,
} from '../../lib/adjusted-verdict.js';

import { reconstructReviewFindings } from '../../lib/review-record.js';

const logger = new Logger({ serviceName: 'get-audit-trail-handler' });

/**
 * Injectable seam (`!22` convention: no module mocking; tests overwrite the
 * properties of this object). Every DynamoDB read the export needs goes through
 * here so the handler is fully offline-testable.
 */
export const deps = {
  getEvaluationStatus,
  getEvaluationResults,
  getOriginalSnapshot,
  listDispositions,
  listAuditEvents,
  getReviewSession,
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

  logger.info('Get audit-trail export request', {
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
    // The audit-trail export is a reviewer/approver-role read (task 8.5 +
    // task 11, Req 10.1/10.3): require the reviewer Cognito group, checked
    // SERVER-SIDE against the VERIFIED JWT claims — never a client decode.
    if (!isReviewer(event)) {
      logger.warn('Audit-trail export rejected: caller is not a reviewer', {
        userId,
        requiredGroup: REVIEWER_GROUP,
      });
      return respond(403, origin, {
        error: `Forbidden - the ${REVIEWER_GROUP} role is required to export the audit trail`,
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

    // --- Read every layer (all read-only) ---------------------------------
    // The four Req-7.8 layers plus the session summary. All in parallel; none
    // of these writes. The snapshot may be null (older eval); working results
    // may be null (nothing computed yet) — both are tolerated so the export
    // still returns a package with whatever exists.
    const [
      snapshot,
      workingResults,
      dispositionRecords,
      auditEvents,
      session,
      reviewStatus,
    ] = await Promise.all([
      deps.getOriginalSnapshot(evaluationId),
      deps.getEvaluationResults(evaluationId),
      deps.listDispositions(evaluationId),
      deps.listAuditEvents(evaluationId),
      deps.getReviewSession(evaluationId),
      deps.getReviewStatus(evaluationId),
    ]);

    // --- Layer 4: raw + adjusted per-framework verdict matrices -----------
    // Raw = the immutable snapshot's findings (falling back to the working
    // gaps only when no snapshot exists — an older eval); adjusted = the
    // working findings counting only those left `open` after review. Computed
    // by the SAME pure layer the review read path uses (task 6); kept as
    // separate inputs so raw can never be perturbed by an edit/disposition.
    const rawFindings: AdjustableFinding[] = (snapshot?.gaps ??
      workingResults?.gaps ??
      []) as AdjustableFinding[];
    const dispositions: FindingDisposition[] = dispositionRecords.map((r) => ({
      findingId: r.findingId,
      disposition: r.disposition,
    }));
    const workingFindings: AdjustableFinding[] = reconstructReviewFindings({
      resultsGaps: (workingResults?.gaps ?? []) as AdjustableFinding[],
      snapshotGaps: (snapshot?.gaps ?? []) as AdjustableFinding[],
      dispositions: dispositionRecords,
    });

    const { raw, adjusted } = computeReviewMatrices({
      rawFindings,
      workingFindings,
      dispositions,
    });

    // The override headline, when the session carries one — presented ON TOP
    // of raw+adjusted, never replacing them (the raw + adjusted matrices at
    // override time are preserved on the session as overrideRaw/overrideAdjusted).
    const override = session?.overrideVerdict
      ? {
          verdict: session.overrideVerdict,
          justification: session.overrideJustification ?? null,
          overriddenBy: session.overriddenBy ?? null,
          overriddenAt: session.overriddenAt ?? null,
          raw: session.overrideRaw ?? null,
          adjusted: session.overrideAdjusted ?? null,
        }
      : null;

    // --- The session summary (who reviewed it and how it was disposed) ----
    const sessionSummary = {
      reviewer: session?.reviewer ?? null,
      approver: session?.approver ?? null,
      startedAt: session?.startedAt ?? null,
      approvedAt: session?.approvedAt ?? null,
      reviewStatus,
      // Send Back attribution (task 7.2), when the eval was returned.
      sentBackBy: session?.sentBackBy ?? null,
      sentBackAt: session?.sentBackAt ?? null,
      sendBackReason: session?.sendBackReason ?? null,
      // The terminal posture snapshot preserved at a terminal state (task 8.1).
      terminalState: session?.terminalState ?? null,
      terminalRaw: session?.terminalRaw ?? null,
      terminalAdjusted: session?.terminalAdjusted ?? null,
      terminalAt: session?.terminalAt ?? null,
      notes: session?.notes ?? [],
      overallNote: session?.overallNote ?? null,
    };

    // --- The single portable assessment-package artifact (Req 7.8) --------
    // All four layers present in ONE response: originalSnapshot, auditEvents,
    // dispositions, and verdicts (raw + adjusted + override), plus the session
    // summary and provenance. Self-contained: an auditor can archive this
    // object as-is.
    const artifact = {
      artifactType: 'pace-adjudication-trail',
      artifactVersion: 2,
      exportedAt: new Date().toISOString(),
      evaluationId,
      serviceName: status.serviceName,
      assessment: {
        evaluatedBy: status.userId,
        status: status.status,
        currentStage: status.currentStage,
        createdAt: status.createdAt,
      },
      session: sessionSummary,
      // Layer 1: the immutable original AI output. Null (with the flag below)
      // for an older evaluation that predates the snapshot record.
      originalSnapshot: snapshot,
      snapshotPresent: snapshot !== null,
      // Layer 2: the full chronological append-only event log.
      auditEvents,
      // Layer 3: the final per-finding dispositions (each with justification +
      // authorityRef/expiry where set, and decidedBy/decidedAt).
      dispositions: dispositionRecords,
      // Layer 4: BOTH verdict matrices, plus the override headline if any.
      verdicts: {
        raw,
        adjusted,
        override,
      },
    };

    logger.info('Audit-trail export assembled', {
      evaluationId,
      snapshotPresent: snapshot !== null,
      auditEventCount: auditEvents.length,
      dispositionCount: dispositionRecords.length,
      rawFrameworkCount: Object.keys(raw).length,
      adjustedFrameworkCount: Object.keys(adjusted).length,
      hasOverride: override !== null,
    });

    return respond(200, origin, artifact);
  } catch (error) {
    logger.error('Error getting audit-trail export', { error });
    return respond(500, origin, { error: 'Internal server error' });
  }
};
