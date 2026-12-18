/**
 * Per-finding adjudication ACTIONS — accept / edit / dismiss
 * (pace-review-and-adjudication task 5.2, Requirements 5.1 / 5.2 / 5.6).
 *
 * WHAT THIS IS
 * ------------
 * Task 5.1 built the disposition RECORD (`DispositionSchema`) and its
 * persistence primitive (`putDisposition`). This module builds the reviewer's
 * VERBS on top of that record — one function per action — and is the layer the
 * PATCH endpoint (`functions/patch-finding`) calls. Keeping the verbs here,
 * separate from the HTTP handler, is what lets them be unit-tested offline
 * (deps stubbed) and lets task 5.4 (flag) add its verb beside these without a
 * rewrite.
 *
 * THE VERBS
 * ---------
 * Task 5.2 (accept / edit / dismiss):
 *   - accept  → disposition `state: 'open'`. The finding is valid and COUNTS
 *               toward its framework's verdict (Req 5.1). No justification.
 *   - dismiss → disposition `state: 'dismissed'` WITH a required, non-empty
 *               justification (Req 5.6). "Not a real finding" — removed from the
 *               counted set, but the AI original stays in the immutable
 *               SNAPSHOT (which this module never mutates).
 *   - edit    → correct the working finding's content AND preserve the ORIGINAL
 *               (AI) value for diffing (Req 5.2). The original is copied FROM
 *               THE IMMUTABLE SNAPSHOT — never from the client, which cannot be
 *               trusted to supply "the original".
 *
 * Task 5.3 (review dispositions — all require a justification and write only a
 * disposition, like dismiss):
 *   - markNotApplicable      → `state: 'not_applicable'` (Req 5.3). Valid in
 *               general but doesn't apply here; excluded from the verdict, stays
 *               visible.
 *   - acceptRisk             → `state: 'risk_accepted'` (Req 5.4). Knowingly
 *               accepted without a fix; remains counted because the compliance
 *               requirement is unmet. Requires `authorityRef` and future `expiry`.
 *   - markCompensatingControl→ `state: 'compensating_control'` (Req 5.5).
 *               Addressed by a control elsewhere; the justification carries the
 *               control description. Excluded from the verdict, stays visible.
 *
 * Task 5.4 (flag-for-follow-up — NOT a disposition state, a follow-up marker):
 *   - flagFinding   → keeps `state: 'open'` (so the finding STILL COUNTS toward
 *               the verdict — this is the key difference from the 5.3 states)
 *               and sets `followUp: true`. "Unsure — mark for follow-up." A
 *               justification is OPTIONAL (state is `open`, which needs none).
 *   - unflagFinding → clears the flag (`followUp: false`), keeps `state: 'open'`
 *               — resolving a flag returns the finding to a normal open finding.
 *   - hasUnresolvedFollowUps → pure predicate: does ANY disposition carry an
 *               unresolved follow-up flag? Task 7 calls this to BLOCK approval;
 *               5.4 only SETS the flag and exposes this capability, it does not
 *               wire the gate itself.
 *
 * TWO TRUST INVARIANTS (this is a compliance product)
 * ---------------------------------------------------
 *   1. `decidedBy` / `decidedAt` are set SERVER-SIDE by every verb. `decidedBy`
 *      is the verified JWT `sub` the endpoint passes in as `actor`; a
 *      client-supplied actor is NEVER accepted (the request-schema/handler
 *      strips it, and these functions take `actor` as a separate argument, so a
 *      body field can't reach the stored record). `decidedAt` is a server clock
 *      read here.
 *   2. The SNAPSHOT is read, never written. An edit COPIES the original finding
 *      fields out of the snapshot into the disposition's `originalValue`; the
 *      snapshot record itself is untouched (task 8 enforces that broadly).
 *
 * VALIDATION
 * ----------
 * Every verb builds a `Disposition` and persists it through
 * `deps.putDisposition`, which re-validates against `DispositionSchema` (incl.
 * the "justification required unless open" refinement) BEFORE any DynamoDB
 * call. dismiss additionally rejects an empty justification up front so the
 * error is a clear domain error, not a schema stack trace.
 */

import { Logger } from '@aws-lambda-powertools/logger';
import type { AnalysisOutput, Disposition } from './analysis-schema.js';
import { isFutureRiskAcceptanceExpiry } from './analysis-schema.js';
import { deriveFindingId, indexFindingsById } from './finding-id.js';
import type { AuditAction } from './audit-event.js';
import {
  getDisposition,
  getEvaluationResults,
  getReviewStatus,
  getOriginalSnapshot,
  commitFindingMutation,
  startReviewSession,
  setReviewStatus,
  type DispositionRecord,
} from './dynamo-client.js';

const logger = new Logger({ serviceName: 'adjudication' });

/**
 * Injectable seam (`!22` convention: no module mocking; tests overwrite the
 * properties of this object). Every DynamoDB touch the verbs make goes through
 * here so the action layer is fully offline-testable. Production uses the real
 * bindings.
 *
 * `appendAuditEvent` / `startReviewSession` / `getReviewStatus` /
 * `setReviewStatus` are here for task 8: every verb appends ONE audit event on
 * success, and the FIRST adjudication action on a `pending_review` evaluation
 * opens the review session (records reviewer/startedAt and moves the lifecycle
 * to `in_review`).
 */
export const deps = {
  getEvaluationResults,
  getOriginalSnapshot,
  getDisposition,
  getReviewStatus,
  commitFindingMutation,
  startReviewSession,
  setReviewStatus,
};

/** A finding as it lives in the RESULTS item (a gap). */
type Finding = AnalysisOutput['gaps'][number];

/**
 * The subset of a finding a reviewer may change via **Edit** (Req 5.2):
 * wording (`finding`), `severity`, `framework`, policy citation
 * (`policyCitation`), and mitigatability (`isMitigatable` + its
 * `hardStopReason`), plus the `dimension` that (with framework + citation)
 * forms the finding's identity. Everything is optional — an edit is a partial
 * patch of just the fields the reviewer touched. Absent fields are left as-is.
 *
 * `remediation` is deliberately NOT editable here: per-gap remediation is a
 * phase-2 product (task 1) generated only for `open` gaps after approval;
 * letting a reviewer hand-edit it is out of scope for 5.2.
 */
export interface FindingEdit {
  dimension?: string;
  finding?: string;
  policyCitation?: string;
  framework?: string;
  severity?: Finding['severity'];
  isMitigatable?: boolean;
  hardStopReason?: string;
}

/** The identity-forming fields — changing any of these changes the derived id. */
const IDENTITY_FIELDS: ReadonlyArray<keyof FindingEdit> = [
  'framework',
  'policyCitation',
  'dimension',
];

/**
 * Copy just the finding's ORIGINAL identifying + content fields into the shape
 * stored as `disposition.originalValue`. Kept to concrete scalar fields (never
 * the whole item) so the preserved original is a clean diff baseline.
 */
function snapshotOriginalValue(finding: Finding): Record<string, unknown> {
  return {
    findingId: finding.findingId,
    dimension: finding.dimension,
    finding: finding.finding,
    policyCitation: finding.policyCitation,
    framework: finding.framework,
    severity: finding.severity,
    isMitigatable: finding.isMitigatable,
    hardStopReason: finding.hardStopReason,
  };
}

/**
 * Locate a finding by its stable id within an AnalysisOutput's gaps.
 *
 * Uses `indexFindingsById` so the lookup is by derived id, not array position
 * (Req 3.2). Returns both the finding and its array index (the index is only
 * used to write the edit back into the same slot — the binding is still by id).
 */
function findGapById(
  results: AnalysisOutput,
  findingId: string
): { finding: Finding; index: number } | null {
  const index = results.gaps.findIndex(
    (g) => deriveFindingId(g) === findingId
  );
  if (index === -1) return null;
  return { finding: results.gaps[index], index };
}

/** Error thrown when the target finding does not exist in the evaluation. */
export class FindingNotFoundError extends Error {
  constructor(public readonly findingId: string) {
    super(`Finding not found: ${findingId}`);
    this.name = 'FindingNotFoundError';
  }
}

/** Error thrown when the evaluation has no results yet. */
export class EvaluationResultsNotFoundError extends Error {
  constructor(public readonly evaluationId: string) {
    super(`Evaluation results not found: ${evaluationId}`);
    this.name = 'EvaluationResultsNotFoundError';
  }
}

/** Review mutations are allowed only before a terminal decision. */
export class ReviewNotMutableError extends Error {
  constructor(public readonly reviewStatus: string | null) {
    super(`Review is not mutable in state ${reviewStatus ?? 'unknown'}`);
    this.name = 'ReviewNotMutableError';
  }
}

export class ConcurrentReviewMutationError extends Error {
  constructor() {
    super('Review changed concurrently; reload it before retrying');
    this.name = 'ConcurrentReviewMutationError';
  }
}

/** Error thrown when a verb that requires a justification is given none. */
export class JustificationRequiredError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'JustificationRequiredError';
  }
}

/** Invalid or stale evidence cannot authorize accepted risk. */
export class InvalidRiskAcceptanceError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'InvalidRiskAcceptanceError';
  }
}

/**
 * The server-established decision attribution stamped on every disposition.
 * `actor` is the VERIFIED JWT identity passed in by the endpoint (never a
 * client body field); `at` defaults to a server clock read.
 */
export interface ActionContext {
  /** Verified JWT `sub` — the adjudicator. Never client-supplied. */
  actor: string;
  /** ISO-8601 decision time. Defaults to `new Date().toISOString()`. */
  at?: string;
}

// ---------------------------------------------------------------------
// Task 8 — session opening + audit-event emission (shared by every verb)
// ---------------------------------------------------------------------
//
// AUDIT-WRITE-FAILURE POLICY (compliance product): the audit event is the
// tamper-evidence foundation, so a failure to append it is SURFACED (the verb
// rejects) rather than swallowed — but only AFTER the primary state change
// (the disposition / edit) has already been persisted, so a failed audit write
// never corrupts or rolls back the adjudicated state. The disposition stands;
// the caller learns the audit trail did not record and can retry. We do NOT
// silently drop the event.
//
// SESSION OPEN: the FIRST adjudication action on a `pending_review` evaluation
// records the reviewer + startedAt and moves the lifecycle `pending_review →
// in_review` (design: "reviewer opens (snapshot taken)"; the snapshot is
// already written at assessment time, so opening review only records the opener
// and advances the state). `startReviewSession` is write-once for the opener,
// so subsequent actions are a benign no-op. This is best-effort and MUST NOT
// break the action: a failure here is logged and swallowed (the disposition and
// its audit event are what matter for correctness).

/**
 * Open the review session on the first adjudication action. Records the
 * reviewer/startedAt (write-once) and, when the evaluation is still
 * `pending_review`, advances it to `in_review`. Best-effort: never throws into
 * the caller — a failure is logged and ignored so it cannot block the action.
 */
async function openReviewIfFirstAction(
  evaluationId: string,
  ctx: ActionContext,
  at: string
): Promise<void> {
  // Fail closed before every mutation. Published and rejected records are
  // immutable, and a missing/unknown lifecycle is not safe to edit.
  const reviewStatus = await deps.getReviewStatus(evaluationId);
  if (reviewStatus !== 'pending_review' && reviewStatus !== 'in_review') {
    throw new ReviewNotMutableError(reviewStatus);
  }

  try {
    const opened = await deps.startReviewSession(evaluationId, ctx.actor, at);
    if (!opened) return;
    if (reviewStatus === 'pending_review') {
      await deps.setReviewStatus(evaluationId, 'in_review');
    }
  } catch (error) {
    logger.warn('Opening review session failed (non-fatal); continuing', {
      evaluationId,
      error,
    });
  }
}

/**
 * Choose the disposition audit action for a disposition write: `disposition_set`
 * when NO prior disposition existed, `disposition_changed` when one did (design
 * action enum). The finding-content verbs (edit/flag/unflag) pass their own
 * action instead of calling this.
 */
function dispositionAction(prior: Disposition | null | undefined): AuditAction {
  return prior ? 'disposition_changed' : 'disposition_set';
}

/**
 * Emit ONE audit event for a finding-level action, AFTER the primary state
 * change succeeded. Rethrows on failure (see AUDIT-WRITE-FAILURE POLICY).
 */
async function emitFindingEvent(
  evaluationId: string,
  findingId: string,
  action: AuditAction,
  at: string,
  ctx: ActionContext,
  disposition: Disposition,
  prior: Disposition | null | undefined,
  opts: {
    before?: Record<string, unknown>;
    after?: Record<string, unknown>;
    justification?: string;
  } = {},
  updatedResults?: AnalysisOutput
): Promise<void> {
  try {
    await deps.commitFindingMutation(
      evaluationId,
      findingId,
      disposition,
      prior?.decidedAt,
      {
        timestamp: at,
        actor: ctx.actor,
        action,
        findingId,
        beforeValue: opts.before,
        afterValue: opts.after,
        justification: opts.justification,
      },
      updatedResults
    );
  } catch (error) {
    if ((error as { name?: string })?.name === 'TransactionCanceledException') {
      throw new ConcurrentReviewMutationError();
    }
    throw error;
  }
}

/**
 * Project a disposition into the compact JSON recorded as an audit event's
 * before/after value. Undefined when there is no prior/after disposition.
 */
function dispositionSnapshot(
  disposition: Disposition | null | undefined
): Record<string, unknown> | undefined {
  if (!disposition) return undefined;
  return {
    state: disposition.state,
    justification: disposition.justification,
    followUp: disposition.followUp,
    authorityRef: disposition.authorityRef,
    expiry: disposition.expiry,
  };
}

/**
 * ACCEPT (UI: "Confirm") — mark a finding valid and keep it `open` (Req 5.1).
 *
 * The finding COUNTS toward its framework's adjusted verdict. No justification
 * is required (only non-`open` states require one). `decidedBy`/`decidedAt` are
 * server-side. Preserves any `followUp`/`editedFromOriginal` already recorded
 * on a prior disposition for this finding (accepting a previously-edited
 * finding must not silently drop the edit provenance).
 *
 * @returns the persisted `Disposition`.
 */
export async function acceptFinding(
  evaluationId: string,
  findingId: string,
  ctx: ActionContext
): Promise<Disposition> {
  const at = ctx.at ?? new Date().toISOString();
  await openReviewIfFirstAction(evaluationId, ctx, at);
  const prior = await deps.getDisposition(evaluationId, findingId);

  const disposition: Disposition = {
    state: 'open',
    // Preserve edit/flag provenance from any prior disposition.
    originalValue: prior?.originalValue,
    editedFromOriginal: prior?.editedFromOriginal ?? false,
    followUp: prior?.followUp ?? false,
    decidedBy: ctx.actor,
    decidedAt: at,
  };

  logger.info('Accepting finding (open)', { evaluationId, findingId });
  await emitFindingEvent(
    evaluationId,
    findingId,
    dispositionAction(prior),
    at,
    ctx,
    disposition,
    prior,
    {
    before: dispositionSnapshot(prior),
    after: dispositionSnapshot(disposition),
  });
  return disposition;
}

/**
 * DISMISS (UI: "Reject") — mark a finding as not real (hallucinated/duplicate)
 * with a REQUIRED justification (Req 5.6).
 *
 * The finding is removed from the counted set (state `dismissed`), but its AI
 * original stays in the immutable SNAPSHOT — this verb never touches the
 * snapshot or the RESULTS item; it only writes a disposition. An empty/blank
 * justification is rejected here (a clear domain error) before the schema would
 * also reject it.
 *
 * @returns the persisted `Disposition`.
 */
export async function dismissFinding(
  evaluationId: string,
  findingId: string,
  justification: string,
  ctx: ActionContext
): Promise<Disposition> {
  if (justification === undefined || justification.trim().length === 0) {
    throw new JustificationRequiredError(
      'A non-empty justification is required to dismiss a finding'
    );
  }

  const at = ctx.at ?? new Date().toISOString();
  await openReviewIfFirstAction(evaluationId, ctx, at);
  const prior = await deps.getDisposition(evaluationId, findingId);

  const disposition: Disposition = {
    state: 'dismissed',
    justification,
    // Keep any preserved original / edit provenance so a dismiss after an
    // edit still records what the finding originally was.
    originalValue: prior?.originalValue,
    editedFromOriginal: prior?.editedFromOriginal ?? false,
    followUp: prior?.followUp ?? false,
    decidedBy: ctx.actor,
    decidedAt: at,
  };

  logger.info('Dismissing finding', { evaluationId, findingId });
  await emitFindingEvent(
    evaluationId,
    findingId,
    dispositionAction(prior),
    at,
    ctx,
    disposition,
    prior,
    {
    before: dispositionSnapshot(prior),
    after: dispositionSnapshot(disposition),
    justification,
  });
  return disposition;
}

// ---------------------------------------------------------------------
// Review dispositions
// (pace-review-and-adjudication task 5.3, Requirements 5.3 / 5.4 / 5.5)
// ---------------------------------------------------------------------
//
// These verbs each set a non-`open` disposition state with a required
// justification. They write only a disposition, stamp `decidedBy`/`decidedAt`
// server-side, and preserve prior edit/flag provenance. Not-applicable and
// compensating-control findings are excluded from verdict math. Accepted risk
// remains counted because the requirement is still unmet; its authority and
// expiry explain why that known gap is being tolerated.

/**
 * NOT APPLICABLE (UI: "Not Applicable") — the finding is valid in general but
 * does not apply to this environment (Req 5.3).
 *
 * Sets `state: 'not_applicable'` with a REQUIRED, non-empty justification.
 * Excluded from the adjusted verdict (state != `open`) but stays visible. Like
 * dismiss, this writes only a disposition — it does not touch RESULTS or the
 * snapshot. An empty/blank justification is rejected here (a clear domain
 * error) before the schema would also reject it.
 *
 * @returns the persisted `Disposition`.
 */
export async function markNotApplicable(
  evaluationId: string,
  findingId: string,
  justification: string,
  ctx: ActionContext
): Promise<Disposition> {
  if (justification === undefined || justification.trim().length === 0) {
    throw new JustificationRequiredError(
      'A non-empty justification is required to mark a finding not applicable'
    );
  }

  const at = ctx.at ?? new Date().toISOString();
  await openReviewIfFirstAction(evaluationId, ctx, at);
  const prior = await deps.getDisposition(evaluationId, findingId);

  const disposition: Disposition = {
    state: 'not_applicable',
    justification,
    // Preserve any preserved original / edit / flag provenance.
    originalValue: prior?.originalValue,
    editedFromOriginal: prior?.editedFromOriginal ?? false,
    followUp: prior?.followUp ?? false,
    decidedBy: ctx.actor,
    decidedAt: at,
  };

  logger.info('Marking finding not applicable', { evaluationId, findingId });
  await emitFindingEvent(
    evaluationId,
    findingId,
    dispositionAction(prior),
    at,
    ctx,
    disposition,
    prior,
    {
    before: dispositionSnapshot(prior),
    after: dispositionSnapshot(disposition),
    justification,
  });
  return disposition;
}

/**
 * ACCEPT RISK (UI: "Accept Risk") — the finding is valid but knowingly accepted
 * without a fix (Req 5.4, grouped under task 5.3).
 *
 * Sets `state: 'risk_accepted'` with a required non-empty justification,
 * authority reference, and future expiry. The finding remains in pass/fail
 * computation because accepting risk does not satisfy the compliance
 * requirement. It receives no generated remediation, and the decision metadata
 * remains visible in the published gap and audit record. Like dismiss, this
 * writes only a disposition; RESULTS and the snapshot are untouched. An
 * empty/blank justification is rejected here before the schema would.
 *
 * @param opts required authority and future expiry for the accepted risk.
 * @returns the persisted `Disposition`.
 */
export async function acceptRisk(
  evaluationId: string,
  findingId: string,
  justification: string,
  ctx: ActionContext,
  opts: { authorityRef: string; expiry: string }
): Promise<Disposition> {
  if (justification === undefined || justification.trim().length === 0) {
    throw new JustificationRequiredError(
      'A non-empty justification is required to accept the risk of a finding'
    );
  }

  const at = ctx.at ?? new Date().toISOString();
  if (!opts.authorityRef.trim()) {
    throw new InvalidRiskAcceptanceError(
      'A non-empty authority reference is required to accept risk'
    );
  }
  if (!isFutureRiskAcceptanceExpiry(opts.expiry, Date.parse(at))) {
    throw new InvalidRiskAcceptanceError(
      'A valid future expiry is required to accept risk'
    );
  }

  await openReviewIfFirstAction(evaluationId, ctx, at);
  const prior = await deps.getDisposition(evaluationId, findingId);

  const disposition: Disposition = {
    state: 'risk_accepted',
    justification,
    // Required evidence was validated above; DispositionSchema revalidates its
    // persisted shape before the transaction writes it.
    authorityRef: opts.authorityRef,
    expiry: opts.expiry,
    // Preserve any preserved original / edit / flag provenance.
    originalValue: prior?.originalValue,
    editedFromOriginal: prior?.editedFromOriginal ?? false,
    followUp: prior?.followUp ?? false,
    decidedBy: ctx.actor,
    decidedAt: at,
  };

  logger.info('Accepting risk on finding', {
    evaluationId,
    findingId,
    hasAuthorityRef: true,
    hasExpiry: true,
  });
  await emitFindingEvent(
    evaluationId,
    findingId,
    dispositionAction(prior),
    at,
    ctx,
    disposition,
    prior,
    {
    before: dispositionSnapshot(prior),
    after: dispositionSnapshot(disposition),
    justification,
  });
  return disposition;
}

/**
 * COMPENSATING CONTROL (UI: "Covered Elsewhere") — the finding is addressed by
 * a control elsewhere (Req 5.5, grouped under task 5.3).
 *
 * Sets `state: 'compensating_control'` with a REQUIRED, non-empty
 * justification. The design says this requires "a description of that control";
 * the 5.1 schema has no dedicated control-description field, so the
 * `justification` CARRIES that description (a dedicated field is out of scope
 * here). Excluded from the adjusted verdict (state != `open`) but stays
 * visible. Like dismiss, this writes only a disposition; RESULTS and the
 * snapshot are untouched. An empty/blank justification is rejected here before
 * the schema would.
 *
 * @returns the persisted `Disposition`.
 */
export async function markCompensatingControl(
  evaluationId: string,
  findingId: string,
  justification: string,
  ctx: ActionContext
): Promise<Disposition> {
  if (justification === undefined || justification.trim().length === 0) {
    throw new JustificationRequiredError(
      'A description of the compensating control is required to mark a finding covered elsewhere'
    );
  }

  const at = ctx.at ?? new Date().toISOString();
  await openReviewIfFirstAction(evaluationId, ctx, at);
  const prior = await deps.getDisposition(evaluationId, findingId);

  const disposition: Disposition = {
    state: 'compensating_control',
    justification,
    // Preserve any preserved original / edit / flag provenance.
    originalValue: prior?.originalValue,
    editedFromOriginal: prior?.editedFromOriginal ?? false,
    followUp: prior?.followUp ?? false,
    decidedBy: ctx.actor,
    decidedAt: at,
  };

  logger.info('Marking finding as covered by a compensating control', {
    evaluationId,
    findingId,
  });
  await emitFindingEvent(
    evaluationId,
    findingId,
    dispositionAction(prior),
    at,
    ctx,
    disposition,
    prior,
    {
    before: dispositionSnapshot(prior),
    after: dispositionSnapshot(disposition),
    justification,
  });
  return disposition;
}

/**
 * The result of an edit: the persisted disposition plus the new stable id the
 * edited finding now carries (which differs from the input `findingId` when an
 * identity field — framework / policyCitation / dimension — was changed).
 */
export interface EditResult {
  disposition: Disposition;
  /** The (possibly unchanged) findingId the disposition is keyed on. */
  findingId: string;
  /** The stable id the edited finding content now derives to. */
  editedFindingId: string;
}

/**
 * EDIT (UI: "Edit") — correct a finding's content and PRESERVE the original
 * (Req 5.2).
 *
 * What it does, in order:
 *   1. Loads the current RESULTS and locates the finding BY ID (not index).
 *   2. Captures the pre-edit original — sourced from the immutable SNAPSHOT,
 *      NOT from the client — into `disposition.originalValue`, but ONLY on the
 *      FIRST edit. If a disposition already records `originalValue`, that
 *      snapshot-derived original is kept; a second edit must not overwrite the
 *      true original with an already-edited value.
 *   3. Applies the allowed field changes to the working finding in RESULTS and
 *      persists RESULTS (the snapshot stays pristine).
 *   4. Writes the disposition with `editedFromOriginal: true`, server-side
 *      `decidedBy`/`decidedAt`.
 *
 * IDENTITY-FIELD CHANGES (important):
 * Editing `framework`, `policyCitation`, or `dimension` changes the finding's
 * DERIVED id (`deriveFindingId`). We deliberately keep the disposition and the
 * edit KEYED ON THE ORIGINAL `findingId` passed in — the disposition binds to
 * the finding the reviewer opened, tracked as an edit OF that original finding,
 * NOT as a brand-new finding. This keeps the disposition bound and avoids
 * orphaning it under a new id. The `EditResult` reports both ids so a caller
 * can see the derived id changed; re-attach semantics across a full re-run are
 * task 12's concern, not this verb's.
 *
 * The disposition `state` defaults to `open` (an edited finding is still a
 * valid, counted finding unless the reviewer separately dispositions it). A
 * caller may pass `state`/`justification` to combine an edit with a non-open
 * disposition; if so, the schema's justification rule applies.
 *
 * @returns an `EditResult` (persisted disposition + old/new derived ids).
 */
export async function applyFindingEdit(
  evaluationId: string,
  findingId: string,
  edit: FindingEdit,
  ctx: ActionContext,
  opts?: { state?: Disposition['state']; justification?: string }
): Promise<EditResult> {
  const at = ctx.at ?? new Date().toISOString();
  await openReviewIfFirstAction(evaluationId, ctx, at);

  const results = await deps.getEvaluationResults(evaluationId);
  if (!results) {
    throw new EvaluationResultsNotFoundError(evaluationId);
  }

  const located = findGapById(results, findingId);
  if (!located) {
    throw new FindingNotFoundError(findingId);
  }

  const prior = await deps.getDisposition(evaluationId, findingId);

  // --- Preserve the ORIGINAL, from the SNAPSHOT, first-edit only ----------
  // On the first edit we capture the finding's original fields. The source of
  // truth for "the original" is the immutable snapshot (the as-generated AI
  // output), NOT the current working finding and NOT the client. If a prior
  // disposition already preserved an originalValue, we keep it — a second edit
  // must never overwrite the true original with an already-edited value.
  let originalValue = prior?.originalValue;
  if (originalValue === undefined) {
    const snapshot = await deps.getOriginalSnapshot(evaluationId);
    const snapshotFinding = snapshot
      ? indexFindingsById(snapshot.gaps).get(findingId)
      : undefined;
    // Prefer the snapshot's original; fall back to the current working
    // finding only if no snapshot exists yet (defensive — the snapshot is
    // written at assessment completion, before review, so it normally does).
    originalValue = snapshotOriginalValue(snapshotFinding ?? located.finding);
  }

  // --- Apply the allowed field changes to the working finding -------------
  const updatedFinding: Finding = { ...located.finding };
  if (edit.dimension !== undefined) updatedFinding.dimension = edit.dimension;
  if (edit.finding !== undefined) updatedFinding.finding = edit.finding;
  if (edit.policyCitation !== undefined)
    updatedFinding.policyCitation = edit.policyCitation;
  if (edit.framework !== undefined) updatedFinding.framework = edit.framework;
  if (edit.severity !== undefined) updatedFinding.severity = edit.severity;
  if (edit.isMitigatable !== undefined)
    updatedFinding.isMitigatable = edit.isMitigatable;
  if (edit.hardStopReason !== undefined)
    updatedFinding.hardStopReason = edit.hardStopReason;

  // The working finding keeps the ORIGINAL findingId stamp so downstream
  // id-keyed lookups (and this disposition) stay bound to it, even though the
  // finding's *derived* id (framework+citation+dimension) may now differ.
  updatedFinding.findingId = findingId;

  const editedFindingId = deriveFindingId(updatedFinding);
  if (
    editedFindingId !== findingId &&
    IDENTITY_FIELDS.some((f) => edit[f] !== undefined)
  ) {
    logger.info(
      'Edit changed an identity field; disposition stays keyed on the ' +
        'original findingId (tracked as an edit of the original finding, ' +
        'not a new finding)',
      { evaluationId, findingId, editedFindingId }
    );
  }

  const updatedResults: AnalysisOutput = {
    ...results,
    gaps: results.gaps.map((g, i) => (i === located.index ? updatedFinding : g)),
  };
  const disposition: Disposition = {
    state: opts?.state ?? prior?.state ?? 'open',
    justification: opts?.justification ?? prior?.justification,
    originalValue,
    editedFromOriginal: true,
    followUp: prior?.followUp ?? false,
    decidedBy: ctx.actor,
    decidedAt: at,
  };

  logger.info('Applying finding edit', {
    evaluationId,
    findingId,
    identityChanged: editedFindingId !== findingId,
  });
  await emitFindingEvent(
    evaluationId,
    findingId,
    'edit',
    at,
    ctx,
    disposition,
    prior,
    {
      before: originalValue,
      after: { ...snapshotOriginalValue(updatedFinding), editedFindingId },
      justification: opts?.justification,
    },
    updatedResults
  );

  return { disposition, findingId, editedFindingId };
}

// ---------------------------------------------------------------------
// Flag-for-follow-up
// (pace-review-and-adjudication task 5.4, Requirement 5.7)
// ---------------------------------------------------------------------
//
// Flag is NOT a disposition STATE — the design's "UI labels vs. stored codes"
// table lists it as "_(stays `open`, `followUp=true`)_": it does not change
// the verdict, but blocks approval until resolved. So a flagged finding keeps
// `state: 'open'` and therefore STILL COUNTS toward its framework's adjusted
// verdict (this is the crucial difference from the 5.3 excluded-but-visible
// states) — flagging only sets the `followUp: true` marker. Unflagging clears
// it. Both write ONLY a disposition, stamp `decidedBy`/`decidedAt` server-side,
// and preserve any prior edit provenance. Task 7 ENFORCES the approval block
// (via `hasUnresolvedFollowUps` below); this task only SETS the flag correctly.

/**
 * FLAG (UI: "Flag") — mark a finding for follow-up without changing the verdict
 * (Req 5.7).
 *
 * Keeps `state: 'open'` — the finding STILL COUNTS toward its framework's
 * verdict (a flag is "unsure — look again", not an exclusion) — and sets
 * `followUp: true`. While `followUp` is true, task 7's approval gate is blocked
 * (this verb only sets the marker; task 7 enforces the block).
 *
 * A justification is OPTIONAL: the state is `open`, which requires none, and a
 * flag is a "not sure yet" marker rather than a recorded exclusion decision. If
 * a note is supplied it is persisted as the disposition's `justification`.
 * `decidedBy`/`decidedAt` are set server-side. Preserves any prior
 * `originalValue`/`editedFromOriginal` (flagging a previously-edited finding
 * must not drop the edit provenance). Writes only a disposition — RESULTS and
 * the snapshot are untouched.
 *
 * @param opts optional `justification` note for the flag.
 * @returns the persisted `Disposition`.
 */
export async function flagFinding(
  evaluationId: string,
  findingId: string,
  ctx: ActionContext,
  opts?: { justification?: string }
): Promise<Disposition> {
  const at = ctx.at ?? new Date().toISOString();
  await openReviewIfFirstAction(evaluationId, ctx, at);
  const prior = await deps.getDisposition(evaluationId, findingId);

  const note =
    opts?.justification !== undefined && opts.justification.trim().length > 0
      ? opts.justification
      : undefined;

  const disposition: Disposition = {
    // Flag KEEPS the finding counted — state stays open, only followUp flips.
    state: 'open',
    // Optional note (only persisted when a non-empty value is supplied).
    justification: note,
    // Preserve any prior edit provenance.
    originalValue: prior?.originalValue,
    editedFromOriginal: prior?.editedFromOriginal ?? false,
    // The point of the verb: raise the follow-up flag.
    followUp: true,
    decidedBy: ctx.actor,
    decidedAt: at,
  };

  logger.info('Flagging finding for follow-up (stays open)', {
    evaluationId,
    findingId,
  });
  await emitFindingEvent(
    evaluationId,
    findingId,
    'flag',
    at,
    ctx,
    disposition,
    prior,
    {
    before: { followUp: prior?.followUp ?? false },
    after: { followUp: true },
    justification: note,
  });
  return disposition;
}

/**
 * UNFLAG (UI: "Resolve flag") — clear a follow-up flag (Req 5.7).
 *
 * Sets `followUp: false` and keeps `state: 'open'` — resolving a flag returns
 * the finding to a normal open finding (still counted). This is what lets
 * task 7's approval gate become satisfiable again once every flag is resolved.
 * `decidedBy`/`decidedAt` are server-side; prior `originalValue`/
 * `editedFromOriginal` are preserved. Writes only a disposition.
 *
 * @returns the persisted `Disposition`.
 */
export async function unflagFinding(
  evaluationId: string,
  findingId: string,
  ctx: ActionContext
): Promise<Disposition> {
  const at = ctx.at ?? new Date().toISOString();
  await openReviewIfFirstAction(evaluationId, ctx, at);
  const prior = await deps.getDisposition(evaluationId, findingId);

  const disposition: Disposition = {
    // Resolving a flag returns the finding to a normal open finding.
    state: 'open',
    // Keep any note that was recorded on the prior disposition.
    justification: prior?.justification,
    originalValue: prior?.originalValue,
    editedFromOriginal: prior?.editedFromOriginal ?? false,
    // Clear the flag.
    followUp: false,
    decidedBy: ctx.actor,
    decidedAt: at,
  };

  logger.info('Clearing follow-up flag on finding (stays open)', {
    evaluationId,
    findingId,
  });
  await emitFindingEvent(
    evaluationId,
    findingId,
    'unflag',
    at,
    ctx,
    disposition,
    prior,
    {
    before: { followUp: prior?.followUp ?? false },
    after: { followUp: false },
  });
  return disposition;
}

/**
 * Pure predicate: does ANY disposition carry an unresolved follow-up flag?
 *
 * Accepts either bare `Disposition`s or the `{ findingId, disposition }`
 * `DispositionRecord`s that `listDispositions` returns, so task 7 can call it
 * straight off the query result. Returns `true` if any disposition has
 * `followUp === true`; `false` for an empty list or when none are flagged.
 *
 * TASK 7 enforces the actual approval BLOCK using this predicate: approval is
 * gated on "all findings dispositioned AND no unresolved follow-up flag". 5.4
 * only exposes this pure, unit-testable capability; it does not wire the gate.
 */
export function hasUnresolvedFollowUps(
  dispositions: ReadonlyArray<Disposition | DispositionRecord>
): boolean {
  return dispositions.some((d) => {
    const disposition = 'disposition' in d ? d.disposition : d;
    return disposition.followUp === true;
  });
}
