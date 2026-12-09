/**
 * Evaluation-level review actions — Send Back / Override / Add note
 * (pace-review-and-adjudication tasks 7.2 / 7.3 / 7.4,
 *  Requirements 6.2 / 6.3 / 6.4 / 6.5).
 *
 * WHAT THIS IS
 * ------------
 * The APPROVE action (task 7.1, `lib/approval.ts`) is the ONE gated path to
 * publication. These three verbs are the OTHER evaluation-level actions the
 * design's "Actions (the reviewer's verbs)" list names — and NONE of them
 * publish. They sit beside approval, share its structure (typed errors, an
 * `EvalActionContext { actor }`, and an injectable `deps` seam), but only ever
 * touch the REVIEW session (and, for send back, the lifecycle state):
 *
 *   - sendBackEvaluation → return the whole evaluation for a fresh assessment.
 *     Sets `reviewStatus = 'rejected'` (the design's `in_review → rejected`
 *     transition). DISTINCT FROM DELETE: the evaluation record, its RESULTS,
 *     its SNAPSHOT, and its dispositions are ALL retained (Req 6.2 / 6.5) —
 *     this verb never calls a delete. It records who sent it back + when + an
 *     optional reason onto the retained REVIEW session. A re-run is then
 *     initiated via the NORMAL assessment path (the existing start/process
 *     flow, re-eval semantics are task 12); `rejected` permits it and nothing
 *     here blocks a subsequent re-assessment.
 *
 *   - overrideVerdict → set an explicit headline verdict WITH a REQUIRED
 *     justification. PRESERVES raw + adjusted underneath: it computes both the
 *     raw per-framework matrix (from the immutable snapshot) and the adjusted
 *     matrix (working findings + dispositions) and records the override
 *     ALONGSIDE them — the override is an ADDITIONAL recorded headline, never
 *     an overwrite of raw/adjusted, and it never mutates RESULTS or the
 *     SNAPSHOT. Does NOT publish and does NOT set `published` (Req 6.3:
 *     publication still requires the approve gate).
 *
 *   - addReviewNote → append session-level documentation. NO effect on any
 *     verdict, finding, disposition, or lifecycle state (Req 6.4).
 *
 * TRUST (compliance product)
 * --------------------------
 * The actor (`sentBackBy` / `overriddenBy` / note `author`) is the VERIFIED
 * JWT `sub`, passed in as `ctx.actor` by the handler — NEVER a client body
 * field. These verbs take `actor` as a separate argument, so a smuggled body
 * value cannot reach the stored record; the handlers' `.strict()` schemas
 * additionally reject any unmodeled field.
 *
 * PURITY / TESTABILITY
 * --------------------
 * All I/O goes through the injectable `deps` seam (`!22` convention: no module
 * mocking; tests overwrite the properties of `deps`), so the whole flow is
 * offline-testable with the DynamoDB boundary stubbed.
 */

import { Logger } from '@aws-lambda-powertools/logger';
import type { CanonicalVerdict } from './verdict.js';
import {
  computeReviewMatrices,
  type AdjustableFinding,
  type FindingDisposition,
} from './adjusted-verdict.js';
import {
  getEvaluationStatus,
  getEvaluationResults,
  getOriginalSnapshot,
  getReviewStatus,
  listDispositions,
  commitSendBackAction,
  commitOverrideAction,
  commitReviewNoteAction,
  type DispositionRecord,
  type ReviewNote,
} from './dynamo-client.js';

const logger = new Logger({ serviceName: 'evaluation-actions' });

/**
 * Injectable seam. Every boundary these verbs touch — the DynamoDB reads and
 * the REVIEW-session / status writes — goes through here so tests run offline
 * with no AWS/network.
 */
export const deps = {
  getEvaluationStatus,
  getEvaluationResults,
  getOriginalSnapshot,
  getReviewStatus,
  listDispositions,
  commitSendBackAction,
  commitOverrideAction,
  commitReviewNoteAction,
};

/**
 * Load the raw + adjusted per-framework matrices for an evaluation — the raw
 * matrix from the immutable SNAPSHOT's findings, the adjusted matrix from the
 * working findings paired with their dispositions. Read-only: touches neither
 * RESULTS nor the SNAPSHOT. Shared by send-back (terminal posture) and override
 * (headline + terminal), so ONE canonical rule over two finding sets is applied
 * identically in both.
 */
async function loadReviewMatrices(evaluationId: string): Promise<{
  raw: Record<string, CanonicalVerdict>;
  adjusted: Record<string, CanonicalVerdict>;
}> {
  const [snapshot, results, dispositionRecords] = await Promise.all([
    deps.getOriginalSnapshot(evaluationId),
    deps.getEvaluationResults(evaluationId),
    deps.listDispositions(evaluationId),
  ]);

  const rawFindings: AdjustableFinding[] =
    (snapshot?.gaps as AdjustableFinding[] | undefined) ??
    ((results?.gaps as AdjustableFinding[] | undefined) ?? []);
  const workingFindings: AdjustableFinding[] =
    (results?.gaps as AdjustableFinding[] | undefined) ?? [];
  const findingDispositions: FindingDisposition[] = dispositionRecords.map(
    (r: DispositionRecord) => ({ findingId: r.findingId, disposition: r.disposition })
  );

  return computeReviewMatrices({
    rawFindings,
    workingFindings,
    dispositions: findingDispositions,
  });
}

// ---------------------------------------------------------------------
// Shared context + typed errors (handler maps each to a status code).
// ---------------------------------------------------------------------

/** The server-established actor attribution — the verified JWT `sub`. */
export interface EvalActionContext {
  /** Verified JWT `sub` — the reviewer. NEVER client-supplied. */
  actor: string;
  /** ISO-8601 action time. Defaults to `new Date().toISOString()`. */
  at?: string;
}

/** The evaluation does not exist. Handler → 404. */
export class EvaluationNotFoundError extends Error {
  constructor(public readonly evaluationId: string) {
    super(`Evaluation not found: ${evaluationId}`);
    this.name = 'EvaluationNotFoundError';
  }
}

/**
 * An override was requested with an empty/blank justification (Req 6.3
 * requires one). Handler → 400.
 */
export class JustificationRequiredError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'JustificationRequiredError';
  }
}

/** A note was requested with an empty/blank body. Handler → 400. */
export class EmptyNoteError extends Error {
  constructor() {
    super('A non-empty note is required');
    this.name = 'EmptyNoteError';
  }
}

/** Evaluation-level review mutations are blocked after a terminal decision. */
export class ReviewNotMutableError extends Error {
  constructor(public readonly reviewStatus: string | null) {
    super(`Review is not mutable in state ${reviewStatus ?? 'unknown'}`);
    this.name = 'ReviewNotMutableError';
  }
}

async function assertReviewMutable(evaluationId: string): Promise<void> {
  const reviewStatus = await deps.getReviewStatus(evaluationId);
  if (reviewStatus !== 'pending_review' && reviewStatus !== 'in_review') {
    throw new ReviewNotMutableError(reviewStatus);
  }
}

// ---------------------------------------------------------------------
// Send Back (task 7.2, Req 6.2 / 6.5)
// ---------------------------------------------------------------------

/** The result of a send-back. */
export interface SendBackResult {
  evaluationId: string;
  reviewStatus: 'rejected';
  sentBackBy: string;
  sentBackAt: string;
  reason?: string;
}

/**
 * SEND BACK — return the whole evaluation for a fresh assessment WITHOUT
 * publishing, retaining the record and its full review history (Req 6.2 /
 * 6.5). DISTINCT FROM DELETE: nothing is removed — only the lifecycle moves to
 * `rejected` and the send-back attribution is recorded on the retained REVIEW
 * session.
 *
 * A re-run is initiated later via the NORMAL assessment path (the existing
 * start/process-evaluation flow); the `rejected` state permits it and this
 * verb blocks nothing. This verb does not itself trigger the re-run (re-eval
 * semantics are task 12).
 *
 * @param evaluationId The evaluation to send back
 * @param ctx          The verified reviewer identity (JWT `sub`)
 * @param opts         Optional free-text `reason` recorded on the session
 */
export async function sendBackEvaluation(
  evaluationId: string,
  ctx: EvalActionContext,
  opts?: { reason?: string }
): Promise<SendBackResult> {
  const sentBackBy = ctx.actor;
  const sentBackAt = ctx.at ?? new Date().toISOString();

  // Existence check → 404 if missing.
  const status = await deps.getEvaluationStatus(evaluationId);
  if (!status) {
    throw new EvaluationNotFoundError(evaluationId);
  }
  await assertReviewMutable(evaluationId);

  // Compute the terminal posture first, then atomically commit the lifecycle
  // transition, retained attribution, terminal matrices, and audit event.
  const { raw, adjusted } = await loadReviewMatrices(evaluationId);
  await deps.commitSendBackAction(
    evaluationId,
    sentBackBy,
    sentBackAt,
    opts?.reason,
    raw,
    adjusted
  );

  logger.info('Evaluation sent back (retained, not deleted)', {
    evaluationId,
    sentBackBy,
  });

  return {
    evaluationId,
    reviewStatus: 'rejected',
    sentBackBy,
    sentBackAt,
    ...(opts?.reason !== undefined ? { reason: opts.reason } : {}),
  };
}

// ---------------------------------------------------------------------
// Override verdict (task 7.3, Req 6.3)
// ---------------------------------------------------------------------

/** The result of an override. */
export interface OverrideResult {
  evaluationId: string;
  overrideVerdict: CanonicalVerdict;
  overrideJustification: string;
  overriddenBy: string;
  overriddenAt: string;
  /** The raw per-framework matrix, recorded UNDERNEATH the override. */
  raw: Record<string, CanonicalVerdict>;
  /** The adjusted per-framework matrix, recorded UNDERNEATH the override. */
  adjusted: Record<string, CanonicalVerdict>;
}

/**
 * OVERRIDE VERDICT — set an explicit headline verdict with a REQUIRED
 * justification, PRESERVING the raw and adjusted verdicts underneath it (Req
 * 6.3).
 *
 * The override is an ADDITIONAL recorded headline, NOT an overwrite: this verb
 * computes both the raw matrix (from the immutable SNAPSHOT's findings) and the
 * adjusted matrix (the working findings paired with their dispositions) and
 * records all three (override + raw + adjusted) together on the REVIEW session.
 * It NEVER mutates the RESULTS gaps or the SNAPSHOT, and it does NOT publish or
 * set `reviewStatus = 'published'` — publication still requires the approve
 * gate (task 7.1).
 *
 * @param evaluationId The evaluation to override
 * @param ctx          The verified reviewer identity (JWT `sub`)
 * @param input        `verdict` (canonical vocabulary) + a non-empty
 *                     `justification`
 */
export async function overrideVerdict(
  evaluationId: string,
  ctx: EvalActionContext,
  input: { verdict: CanonicalVerdict; justification: string }
): Promise<OverrideResult> {
  const overriddenBy = ctx.actor;
  const overriddenAt = ctx.at ?? new Date().toISOString();

  // Require a non-empty justification (Req 6.3) — a clear domain error before
  // any DynamoDB write. The handler schema also enforces this; re-check here so
  // the action layer is safe when called directly.
  if (input.justification === undefined || input.justification.trim().length === 0) {
    throw new JustificationRequiredError(
      'A non-empty justification is required to override the verdict'
    );
  }

  // Existence check → 404 if missing.
  const status = await deps.getEvaluationStatus(evaluationId);
  if (!status) {
    throw new EvaluationNotFoundError(evaluationId);
  }
  await assertReviewMutable(evaluationId);

  // Load the raw (snapshot) + adjusted matrices so raw and adjusted can be
  // recorded UNDERNEATH the override. ONE canonical rule, two finding sets.
  // Read-only: nothing here mutates RESULTS or the SNAPSHOT.
  const { raw, adjusted } = await loadReviewMatrices(evaluationId);

  // Atomically store the override and its immutable audit event while the
  // review remains mutable.
  await deps.commitOverrideAction(evaluationId, {
    verdict: input.verdict,
    justification: input.justification,
    overriddenBy,
    overriddenAt,
    raw,
    adjusted,
  });

  logger.info('Verdict overridden (raw + adjusted preserved; not published)', {
    evaluationId,
    verdict: input.verdict,
    overriddenBy,
  });

  return {
    evaluationId,
    overrideVerdict: input.verdict,
    overrideJustification: input.justification,
    overriddenBy,
    overriddenAt,
    raw,
    adjusted,
  };
}

// ---------------------------------------------------------------------
// Add review note (task 7.4, Req 6.4)
// ---------------------------------------------------------------------

/** The result of adding a note. */
export interface AddNoteResult {
  evaluationId: string;
  note: ReviewNote;
}

/**
 * ADD REVIEW NOTE — append session-level documentation to the REVIEW session
 * (Req 6.4). NO effect on any verdict, finding, disposition, or lifecycle
 * state: it only appends `{ note, author, at }` to the session's notes list.
 *
 * @param evaluationId The evaluation to annotate
 * @param ctx          The verified reviewer identity (JWT `sub`) — the author
 * @param input        A non-empty `note`
 */
export async function addReviewNote(
  evaluationId: string,
  ctx: EvalActionContext,
  input: { note: string }
): Promise<AddNoteResult> {
  const author = ctx.actor;
  const at = ctx.at ?? new Date().toISOString();

  // Require a non-empty note — a clear domain error before any write.
  if (input.note === undefined || input.note.trim().length === 0) {
    throw new EmptyNoteError();
  }

  // Existence check → 404 if missing.
  const status = await deps.getEvaluationStatus(evaluationId);
  if (!status) {
    throw new EvaluationNotFoundError(evaluationId);
  }
  await assertReviewMutable(evaluationId);

  const note: ReviewNote = { note: input.note, author, at };
  await deps.commitReviewNoteAction(evaluationId, note);

  logger.info('Review note added (no verdict/finding effect)', {
    evaluationId,
    author,
  });

  return { evaluationId, note };
}
