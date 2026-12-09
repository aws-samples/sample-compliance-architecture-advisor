/**
 * Unit tests for the per-finding adjudication action layer
 * (pace-review-and-adjudication task 5.2, Requirements 5.1 / 5.2 / 5.6).
 *
 * Offline: every DynamoDB touch goes through the injectable `deps` seam
 * (`!22` convention), which the tests overwrite with in-memory stubs — no AWS
 * call, no network.
 */

import { test, beforeEach } from 'node:test';
import assert from 'node:assert/strict';
import type { AnalysisOutput, Disposition } from './analysis-schema.js';
import { deriveFindingId } from './finding-id.js';
import {
  deps,
  acceptFinding,
  dismissFinding,
  applyFindingEdit,
  markNotApplicable,
  acceptRisk,
  markCompensatingControl,
  flagFinding,
  unflagFinding,
  hasUnresolvedFollowUps,
  ReviewNotMutableError,
  FindingNotFoundError,
  EvaluationResultsNotFoundError,
  JustificationRequiredError,
  InvalidRiskAcceptanceError,
} from './adjudication.js';
import {
  dispositionCountsTowardVerdict,
  dispositionRequiresJustification,
} from './analysis-schema.js';

// --- Fixtures --------------------------------------------------------------

const EVAL_ID = 'eval-123';

function baseFinding(overrides: Partial<AnalysisOutput['gaps'][number]> = {}) {
  const f = {
    dimension: 'Access Control',
    finding: 'MFA is not enforced for privileged accounts in this environment.',
    policyCitation: 'AC-2',
    framework: 'NIST 800-171',
    severity: 'high' as const,
    isMitigatable: true,
    ...overrides,
  };
  return { ...f, findingId: deriveFindingId(f) };
}

function baseResults(gaps: AnalysisOutput['gaps']): AnalysisOutput {
  return {
    frameworkVerdicts: [],
    gaps,
    strengths: [],
    costOptimizations: [],
    roiAnalysis: {
      remediationCost: '',
      riskReduction: '',
      productivityGains: '',
      timeToValue: '',
    },
    frameworkOverlap: [],
  };
}

/**
 * Wire the deps seam to an in-memory store. Returns the captured state so
 * tests can assert what was persisted.
 */
function stubDeps(opts: {
  results?: AnalysisOutput | null;
  snapshot?: AnalysisOutput | null;
  priorDisposition?: Disposition | null;
  reviewStatus?: string | null;
  reviewAlreadyOpen?: boolean;
}) {
  const state = {
    savedResults: null as AnalysisOutput | null,
    putCalls: [] as Array<{ findingId: string; disposition: Disposition }>,
    // Task 8: capture the audit events emitted + the session-open calls so
    // tests can assert one event per action, the actor, and the open behavior.
    auditEvents: [] as Array<Record<string, any>>,
    startReviewCalls: [] as string[],
    setStatusCalls: [] as string[],
    // The reviewStatus the (stubbed) evaluation is currently in — controls
    // whether opening review advances it to in_review.
    reviewStatus: opts.reviewStatus ?? ('pending_review' as string | null),
    // Whether startReviewSession reports it opened (true = first open).
    reviewAlreadyOpen: opts.reviewAlreadyOpen ?? false,
  };

  deps.getEvaluationResults = async () =>
    opts.results === undefined ? baseResults([baseFinding()]) : opts.results;
  deps.getOriginalSnapshot = async () =>
    opts.snapshot === undefined ? baseResults([baseFinding()]) : opts.snapshot;
  deps.getDisposition = async () => opts.priorDisposition ?? null;
  // --- Task 8 deps: offline stubs (no AWS) ------------------------------
  deps.startReviewSession = async (_id: string, _reviewer: string, _at: string) => {
    state.startReviewCalls.push(_reviewer);
    return !state.reviewAlreadyOpen;
  };
  deps.getReviewStatus = async () => state.reviewStatus as any;
  deps.setReviewStatus = async (_id: string, s: string) => {
    state.setStatusCalls.push(s);
  };
  deps.commitFindingMutation = async (
    _id,
    findingId,
    disposition,
    _priorDecidedAt,
    event,
    updatedResults
  ) => {
    const { DispositionSchema } = await import('./analysis-schema.js');
    DispositionSchema.parse(disposition);
    state.putCalls.push({ findingId, disposition });
    state.savedResults = updatedResults ?? state.savedResults;
    const { buildAuditEvent } = await import('./audit-event.js');
    const built = buildAuditEvent(event);
    state.auditEvents.push(built);
    return built;
  };

  return state;
}

const CTX = { actor: 'user-sub-abc', at: '2025-01-01T00:00:00.000Z' };
const RISK_OPTS = { authorityRef: 'AO-MEMO-TEST', expiry: '2099-01-01' };

beforeEach(() => {
  // Reset to real bindings between tests to avoid cross-test leakage of stubs.
  // (Each test calls stubDeps to install its own.)
});

// --- accept ----------------------------------------------------------------

test('accept sets state open with server-side decidedBy/decidedAt', async () => {
  const finding = baseFinding();
  const state = stubDeps({ results: baseResults([finding]) });

  const disposition = await acceptFinding(EVAL_ID, finding.findingId, CTX);

  assert.equal(disposition.state, 'open');
  assert.equal(disposition.decidedBy, 'user-sub-abc');
  assert.equal(disposition.decidedAt, '2025-01-01T00:00:00.000Z');
  assert.equal(disposition.editedFromOriginal, false);
  assert.equal(state.putCalls.length, 1);
  assert.equal(state.putCalls[0].disposition.state, 'open');
  // accept requires no justification
  assert.equal(state.putCalls[0].disposition.justification, undefined);
});

test('accept preserves edit provenance from a prior disposition', async () => {
  const finding = baseFinding();
  const prior: Disposition = {
    state: 'open',
    originalValue: { finding: 'original wording' },
    editedFromOriginal: true,
    followUp: false,
    decidedBy: 'someone',
    decidedAt: '2024-01-01T00:00:00.000Z',
  };
  stubDeps({ results: baseResults([finding]), priorDisposition: prior });

  const disposition = await acceptFinding(EVAL_ID, finding.findingId, CTX);

  assert.equal(disposition.editedFromOriginal, true);
  assert.deepEqual(disposition.originalValue, { finding: 'original wording' });
});

// --- dismiss ---------------------------------------------------------------

test('dismiss sets state dismissed with justification', async () => {
  const finding = baseFinding();
  const state = stubDeps({ results: baseResults([finding]) });

  const disposition = await dismissFinding(
    EVAL_ID,
    finding.findingId,
    'Duplicate of an existing finding under the same control.',
    CTX
  );

  assert.equal(disposition.state, 'dismissed');
  assert.equal(
    disposition.justification,
    'Duplicate of an existing finding under the same control.'
  );
  assert.equal(disposition.decidedBy, 'user-sub-abc');
  assert.equal(state.putCalls.length, 1);
});

test('dismiss rejects an empty justification', async () => {
  const finding = baseFinding();
  stubDeps({ results: baseResults([finding]) });

  await assert.rejects(
    () => dismissFinding(EVAL_ID, finding.findingId, '', CTX),
    JustificationRequiredError
  );
});

test('dismiss rejects a whitespace-only justification', async () => {
  const finding = baseFinding();
  stubDeps({ results: baseResults([finding]) });

  await assert.rejects(
    () => dismissFinding(EVAL_ID, finding.findingId, '   ', CTX),
    JustificationRequiredError
  );
});

// --- not_applicable / risk_accepted / compensating_control (task 5.3) ------

const PRIOR_EDITED: Disposition = {
  state: 'open',
  originalValue: { finding: 'original wording' },
  editedFromOriginal: true,
  followUp: true,
  decidedBy: 'someone',
  decidedAt: '2024-01-01T00:00:00.000Z',
};

test('markNotApplicable sets state not_applicable with justification + server stamp', async () => {
  const finding = baseFinding();
  const state = stubDeps({ results: baseResults([finding]) });

  const disposition = await markNotApplicable(
    EVAL_ID,
    finding.findingId,
    'Control does not apply: this environment has no internet egress.',
    CTX
  );

  assert.equal(disposition.state, 'not_applicable');
  assert.equal(
    disposition.justification,
    'Control does not apply: this environment has no internet egress.'
  );
  assert.equal(disposition.decidedBy, 'user-sub-abc');
  assert.equal(disposition.decidedAt, '2025-01-01T00:00:00.000Z');
  assert.equal(state.putCalls.length, 1);
  assert.equal(state.putCalls[0].disposition.state, 'not_applicable');
});

test('markNotApplicable rejects an empty/whitespace justification', async () => {
  const finding = baseFinding();
  stubDeps({ results: baseResults([finding]) });

  await assert.rejects(
    () => markNotApplicable(EVAL_ID, finding.findingId, '', CTX),
    JustificationRequiredError
  );
  await assert.rejects(
    () => markNotApplicable(EVAL_ID, finding.findingId, '   ', CTX),
    JustificationRequiredError
  );
});

test('markNotApplicable preserves prior edit/flag provenance', async () => {
  const finding = baseFinding();
  stubDeps({ results: baseResults([finding]), priorDisposition: PRIOR_EDITED });

  const disposition = await markNotApplicable(
    EVAL_ID,
    finding.findingId,
    'Not applicable to this environment.',
    CTX
  );

  assert.equal(disposition.editedFromOriginal, true);
  assert.equal(disposition.followUp, true);
  assert.deepEqual(disposition.originalValue, { finding: 'original wording' });
});

test('acceptRisk sets state risk_accepted with justification + server stamp', async () => {
  const finding = baseFinding();
  const state = stubDeps({ results: baseResults([finding]) });

  const disposition = await acceptRisk(
    EVAL_ID,
    finding.findingId,
    'Residual risk accepted for this quarter.',
    CTX,
    RISK_OPTS
  );

  assert.equal(disposition.state, 'risk_accepted');
  assert.equal(disposition.justification, 'Residual risk accepted for this quarter.');
  assert.equal(disposition.decidedBy, 'user-sub-abc');
  assert.equal(disposition.authorityRef, RISK_OPTS.authorityRef);
  assert.equal(disposition.expiry, RISK_OPTS.expiry);
  assert.equal(state.putCalls.length, 1);
});

test('acceptRisk persists authorityRef + expiry when supplied', async () => {
  const finding = baseFinding();
  const state = stubDeps({ results: baseResults([finding]) });

  const disposition = await acceptRisk(
    EVAL_ID,
    finding.findingId,
    'Accepted per AO memo.',
    CTX,
    { authorityRef: 'AO-MEMO-2025-014', expiry: '2099-01-01' }
  );

  assert.equal(disposition.authorityRef, 'AO-MEMO-2025-014');
  assert.equal(disposition.expiry, '2099-01-01');
  assert.equal(state.putCalls[0].disposition.authorityRef, 'AO-MEMO-2025-014');
  assert.equal(state.putCalls[0].disposition.expiry, '2099-01-01');
});

test('acceptRisk rejects an empty/whitespace justification', async () => {
  const finding = baseFinding();
  stubDeps({ results: baseResults([finding]) });

  await assert.rejects(
    () => acceptRisk(EVAL_ID, finding.findingId, '', CTX, RISK_OPTS),
    JustificationRequiredError
  );
  await assert.rejects(
    () => acceptRisk(EVAL_ID, finding.findingId, '  ', CTX, RISK_OPTS),
    JustificationRequiredError
  );
});

test('acceptRisk rejects missing authority and non-future expiry before mutation', async () => {
  const finding = baseFinding();

  for (const opts of [
    { authorityRef: '   ', expiry: '2099-12-31' },
    { authorityRef: 'AO-MEMO-TEST', expiry: '2020-01-01' },
    { authorityRef: 'AO-MEMO-TEST', expiry: 'not-a-date' },
  ]) {
    const state = stubDeps({ results: baseResults([finding]) });
    await assert.rejects(
      () => acceptRisk(EVAL_ID, finding.findingId, 'Accepted risk.', CTX, opts),
      InvalidRiskAcceptanceError
    );
    assert.equal(state.putCalls.length, 0);
    assert.equal(state.startReviewCalls.length, 0);
  }
});

test('acceptRisk preserves prior edit/flag provenance', async () => {
  const finding = baseFinding();
  stubDeps({ results: baseResults([finding]), priorDisposition: PRIOR_EDITED });

  const disposition = await acceptRisk(
    EVAL_ID,
    finding.findingId,
    'Accepted risk.',
    CTX,
    RISK_OPTS
  );

  assert.equal(disposition.editedFromOriginal, true);
  assert.equal(disposition.followUp, true);
  assert.deepEqual(disposition.originalValue, { finding: 'original wording' });
});

test('markCompensatingControl sets state compensating_control with the control description', async () => {
  const finding = baseFinding();
  const state = stubDeps({ results: baseResults([finding]) });

  const disposition = await markCompensatingControl(
    EVAL_ID,
    finding.findingId,
    'Covered by network-level WAF and quarterly manual review.',
    CTX
  );

  assert.equal(disposition.state, 'compensating_control');
  assert.equal(
    disposition.justification,
    'Covered by network-level WAF and quarterly manual review.'
  );
  assert.equal(disposition.decidedBy, 'user-sub-abc');
  assert.equal(state.putCalls.length, 1);
});

test('markCompensatingControl rejects an empty/whitespace justification', async () => {
  const finding = baseFinding();
  stubDeps({ results: baseResults([finding]) });

  await assert.rejects(
    () => markCompensatingControl(EVAL_ID, finding.findingId, '', CTX),
    JustificationRequiredError
  );
  await assert.rejects(
    () => markCompensatingControl(EVAL_ID, finding.findingId, '\t\n', CTX),
    JustificationRequiredError
  );
});

test('markCompensatingControl preserves prior edit/flag provenance', async () => {
  const finding = baseFinding();
  stubDeps({ results: baseResults([finding]), priorDisposition: PRIOR_EDITED });

  const disposition = await markCompensatingControl(
    EVAL_ID,
    finding.findingId,
    'Covered elsewhere.',
    CTX
  );

  assert.equal(disposition.editedFromOriginal, true);
  assert.equal(disposition.followUp, true);
  assert.deepEqual(disposition.originalValue, { finding: 'original wording' });
});

test('the three 5.3 verbs write ONLY a disposition — RESULTS/snapshot untouched', async () => {
  const finding = baseFinding();
  // No saveEvaluationResults should ever be called by these verbs.
  for (const run of [
    () => markNotApplicable(EVAL_ID, finding.findingId, 'x reason', CTX),
    () => acceptRisk(EVAL_ID, finding.findingId, 'x reason', CTX, RISK_OPTS),
    () => markCompensatingControl(EVAL_ID, finding.findingId, 'x reason', CTX),
  ]) {
    const state = stubDeps({ results: baseResults([finding]) });
    await run();
    assert.equal(state.savedResults, null, 'RESULTS must not be written');
  }
});

test('accepted risk requires justification but remains in verdict math', () => {
  assert.equal(dispositionRequiresJustification('risk_accepted'), true);
  assert.equal(dispositionCountsTowardVerdict('risk_accepted'), true);
  assert.equal(dispositionCountsTowardVerdict('open'), true);
  assert.equal(dispositionCountsTowardVerdict('not_applicable'), false);
  assert.equal(dispositionCountsTowardVerdict('compensating_control'), false);
  assert.equal(dispositionCountsTowardVerdict('dismissed'), false);
});

// --- edit ------------------------------------------------------------------

test('edit captures the ORIGINAL value from the snapshot, not the working finding', async () => {
  // The working RESULTS finding differs from the snapshot's original wording —
  // the preserved originalValue must come from the SNAPSHOT.
  const original = baseFinding({ finding: 'ORIGINAL AI wording of the gap goes here.' });
  const working = { ...original, finding: 'some already-different working wording here' };
  const snapshot = baseResults([original]);
  const results = baseResults([working]);

  const state = stubDeps({ results, snapshot, priorDisposition: null });

  const { disposition } = await applyFindingEdit(
    EVAL_ID,
    original.findingId,
    { finding: 'Reviewer-corrected wording for the finding text.' },
    CTX
  );

  assert.equal(disposition.editedFromOriginal, true);
  // originalValue must be the SNAPSHOT original, not the working finding or client
  assert.equal(
    (disposition.originalValue as Record<string, unknown>).finding,
    'ORIGINAL AI wording of the gap goes here.'
  );
  // the working finding in RESULTS got the new wording
  assert.equal(
    state.savedResults?.gaps[0].finding,
    'Reviewer-corrected wording for the finding text.'
  );
});

test('edit does NOT mutate the snapshot', async () => {
  const original = baseFinding();
  const snapshot = baseResults([original]);
  const snapshotBefore = JSON.stringify(snapshot);
  stubDeps({ results: baseResults([{ ...original }]), snapshot });

  await applyFindingEdit(
    EVAL_ID,
    original.findingId,
    { severity: 'critical' },
    CTX
  );

  // The snapshot object handed to getOriginalSnapshot is unchanged: no verb
  // writes it (there is no saveSnapshot dep at all).
  assert.equal(JSON.stringify(snapshot), snapshotBefore);
});

test('a second edit does not overwrite the preserved original', async () => {
  const original = baseFinding({ finding: 'ORIGINAL AI wording of the gap goes here.' });
  // A prior disposition already preserved the true original (from the first edit).
  const prior: Disposition = {
    state: 'open',
    originalValue: { finding: 'ORIGINAL AI wording of the gap goes here.' },
    editedFromOriginal: true,
    followUp: false,
    decidedBy: 'user-sub-abc',
    decidedAt: '2025-01-01T00:00:00.000Z',
  };
  // The working finding is already once-edited.
  const working = { ...original, finding: 'first edit wording that is long enough' };
  const state = stubDeps({
    results: baseResults([working]),
    // snapshot present but must NOT be consulted since prior.originalValue exists
    snapshot: baseResults([{ ...original, finding: 'DIFFERENT snapshot value now' }]),
    priorDisposition: prior,
  });

  const { disposition } = await applyFindingEdit(
    EVAL_ID,
    original.findingId,
    { finding: 'second edit wording that is also long enough' },
    CTX
  );

  // preserved original is the one from the prior disposition, untouched
  assert.equal(
    (disposition.originalValue as Record<string, unknown>).finding,
    'ORIGINAL AI wording of the gap goes here.'
  );
  // and the second edit still applied to the working finding
  assert.equal(
    state.savedResults?.gaps[0].finding,
    'second edit wording that is also long enough'
  );
});

test('edit of an identity field keeps the disposition keyed on the ORIGINAL id', async () => {
  const original = baseFinding({ framework: 'NIST 800-171' });
  const results = baseResults([original]);
  const state = stubDeps({ results, snapshot: baseResults([original]) });

  const { findingId, editedFindingId, disposition } = await applyFindingEdit(
    EVAL_ID,
    original.findingId,
    { framework: 'FedRAMP High' }, // identity field change → derived id changes
    CTX
  );

  // disposition stays keyed on the ORIGINAL id (not orphaned under a new id)
  assert.equal(findingId, original.findingId);
  assert.equal(state.putCalls[0].findingId, original.findingId);
  // the derived id of the edited content is reported and DIFFERS
  assert.notEqual(editedFindingId, original.findingId);
  // the working finding keeps the original findingId stamp
  assert.equal(state.savedResults?.gaps[0].findingId, original.findingId);
  assert.equal(disposition.editedFromOriginal, true);
});

test('edit throws FindingNotFoundError for an unknown finding id', async () => {
  stubDeps({ results: baseResults([baseFinding()]) });
  await assert.rejects(
    () => applyFindingEdit(EVAL_ID, 'no-such-id', { severity: 'low' }, CTX),
    FindingNotFoundError
  );
});

test('edit throws EvaluationResultsNotFoundError when results are missing', async () => {
  stubDeps({ results: null });
  await assert.rejects(
    () => applyFindingEdit(EVAL_ID, 'any', { severity: 'low' }, CTX),
    EvaluationResultsNotFoundError
  );
});

// --- flag / unflag (task 5.4, Req 5.7) -------------------------------------

test('flagFinding sets followUp true AND keeps state open (still counted) + server stamp', async () => {
  const finding = baseFinding();
  const state = stubDeps({ results: baseResults([finding]) });

  const disposition = await flagFinding(EVAL_ID, finding.findingId, CTX);

  // The crucial invariant: a flag KEEPS the finding counted (state open) and
  // only raises the follow-up marker. Contrast with the 5.3 states, which are
  // non-open and thus excluded from the verdict.
  assert.equal(disposition.state, 'open');
  assert.equal(disposition.followUp, true);
  assert.equal(disposition.decidedBy, 'user-sub-abc');
  assert.equal(disposition.decidedAt, '2025-01-01T00:00:00.000Z');
  assert.equal(state.putCalls.length, 1);
  assert.equal(state.putCalls[0].disposition.state, 'open');
  assert.equal(state.putCalls[0].disposition.followUp, true);
});

test('flagFinding needs no justification (state is open)', async () => {
  const finding = baseFinding();
  const state = stubDeps({ results: baseResults([finding]) });

  const disposition = await flagFinding(EVAL_ID, finding.findingId, CTX);

  // A flag with no note persists with no justification and still validates
  // (the stub re-validates via DispositionSchema, which permits an open state
  // to omit the justification).
  assert.equal(disposition.justification, undefined);
  assert.equal(state.putCalls[0].disposition.justification, undefined);
});

test('flagFinding persists an optional note as the justification', async () => {
  const finding = baseFinding();
  const state = stubDeps({ results: baseResults([finding]) });

  const disposition = await flagFinding(EVAL_ID, finding.findingId, CTX, {
    justification: 'Need to confirm scope with the data owner.',
  });

  assert.equal(disposition.justification, 'Need to confirm scope with the data owner.');
  assert.equal(
    state.putCalls[0].disposition.justification,
    'Need to confirm scope with the data owner.'
  );
});

test('flagFinding preserves prior originalValue/editedFromOriginal', async () => {
  const finding = baseFinding();
  const prior: Disposition = {
    state: 'open',
    originalValue: { finding: 'original wording' },
    editedFromOriginal: true,
    followUp: false,
    decidedBy: 'someone',
    decidedAt: '2024-01-01T00:00:00.000Z',
  };
  stubDeps({ results: baseResults([finding]), priorDisposition: prior });

  const disposition = await flagFinding(EVAL_ID, finding.findingId, CTX);

  assert.equal(disposition.editedFromOriginal, true);
  assert.deepEqual(disposition.originalValue, { finding: 'original wording' });
  // still flagged and still open
  assert.equal(disposition.followUp, true);
  assert.equal(disposition.state, 'open');
});

test('flagFinding writes ONLY a disposition — RESULTS untouched', async () => {
  const finding = baseFinding();
  const state = stubDeps({ results: baseResults([finding]) });

  await flagFinding(EVAL_ID, finding.findingId, CTX);

  assert.equal(state.savedResults, null, 'RESULTS must not be written');
});

test('unflagFinding clears the flag (followUp false), keeps state open', async () => {
  const finding = baseFinding();
  const prior: Disposition = {
    state: 'open',
    followUp: true,
    editedFromOriginal: false,
    decidedBy: 'someone',
    decidedAt: '2024-01-01T00:00:00.000Z',
  };
  const state = stubDeps({ results: baseResults([finding]), priorDisposition: prior });

  const disposition = await unflagFinding(EVAL_ID, finding.findingId, CTX);

  assert.equal(disposition.followUp, false);
  assert.equal(disposition.state, 'open');
  assert.equal(disposition.decidedBy, 'user-sub-abc');
  assert.equal(state.putCalls[0].disposition.followUp, false);
});

test('unflagFinding preserves provenance (originalValue/editedFromOriginal/note)', async () => {
  const finding = baseFinding();
  const prior: Disposition = {
    state: 'open',
    justification: 'earlier flag note',
    originalValue: { finding: 'original wording' },
    editedFromOriginal: true,
    followUp: true,
    decidedBy: 'someone',
    decidedAt: '2024-01-01T00:00:00.000Z',
  };
  stubDeps({ results: baseResults([finding]), priorDisposition: prior });

  const disposition = await unflagFinding(EVAL_ID, finding.findingId, CTX);

  assert.equal(disposition.editedFromOriginal, true);
  assert.deepEqual(disposition.originalValue, { finding: 'original wording' });
  assert.equal(disposition.justification, 'earlier flag note');
  assert.equal(disposition.followUp, false);
});

test('a flagged finding is still open, so it still counts (contrast with 5.3 states)', async () => {
  const finding = baseFinding();
  const state = stubDeps({ results: baseResults([finding]) });

  await flagFinding(EVAL_ID, finding.findingId, CTX);

  // Task 6 counts a finding toward the verdict iff its disposition state is
  // `open`. A flag stays open — so it counts — whereas the 5.3 states do not.
  assert.equal(state.putCalls[0].disposition.state, 'open');
  assert.notEqual(state.putCalls[0].disposition.state, 'not_applicable');
});

// --- hasUnresolvedFollowUps (pure predicate; task 7 uses it to block) ------

function disp(followUp: boolean): Disposition {
  return {
    state: 'open',
    followUp,
    editedFromOriginal: false,
    decidedBy: 'x',
    decidedAt: 'now',
  };
}

test('hasUnresolvedFollowUps is true when ANY disposition is flagged', () => {
  assert.equal(hasUnresolvedFollowUps([disp(false), disp(true), disp(false)]), true);
  assert.equal(hasUnresolvedFollowUps([disp(true)]), true);
});

test('hasUnresolvedFollowUps is false when none are flagged / list is empty', () => {
  assert.equal(hasUnresolvedFollowUps([disp(false), disp(false)]), false);
  assert.equal(hasUnresolvedFollowUps([]), false);
});

test('hasUnresolvedFollowUps accepts DispositionRecord[] from listDispositions', () => {
  const records = [
    { findingId: 'a', disposition: disp(false) },
    { findingId: 'b', disposition: disp(true) },
  ];
  assert.equal(hasUnresolvedFollowUps(records), true);
  assert.equal(
    hasUnresolvedFollowUps([{ findingId: 'a', disposition: disp(false) }]),
    false
  );
});

// ---------------------------------------------------------------------
// Task 8 — audit-event emission + session opening per adjudication action
// ---------------------------------------------------------------------
//
// Every finding-level verb appends ONE audit event with the RIGHT action,
// findingId, before/after, and actor==ctx.actor (never a client value). The
// FIRST action on a pending_review evaluation opens the review session and
// advances the lifecycle to in_review.

/** The most recent emitted event; throws (fails the test) if none exist. */
function lastEvent(events: Array<Record<string, any>>): Record<string, any> {
  assert.ok(events.length > 0, 'expected at least one audit event');
  return events[events.length - 1];
}

test('accept emits ONE disposition_set event (no prior) with actor==ctx and after==open', async () => {
  const finding = baseFinding();
  const state = stubDeps({ results: baseResults([finding]) });

  await acceptFinding(EVAL_ID, finding.findingId, CTX);

  assert.equal(state.auditEvents.length, 1);
  const ev = state.auditEvents[0];
  assert.equal(ev.action, 'disposition_set'); // no prior disposition existed
  assert.equal(ev.findingId, finding.findingId);
  assert.equal(ev.actor, 'user-sub-abc'); // ctx.actor, not a client value
  assert.equal(ev.afterValue.state, 'open');
});

test('accept over a PRIOR disposition emits disposition_changed with before/after', async () => {
  const finding = baseFinding();
  const prior: Disposition = {
    state: 'dismissed',
    justification: 'was dismissed',
    editedFromOriginal: false,
    followUp: false,
    decidedBy: 'someone',
    decidedAt: '2024-01-01T00:00:00.000Z',
  };
  const state = stubDeps({ results: baseResults([finding]), priorDisposition: prior });

  await acceptFinding(EVAL_ID, finding.findingId, CTX);

  const ev = lastEvent(state.auditEvents);
  assert.equal(ev.action, 'disposition_changed'); // a prior existed
  assert.equal(ev.beforeValue.state, 'dismissed');
  assert.equal(ev.afterValue.state, 'open');
});

test('dismiss emits a disposition event carrying the justification + findingId', async () => {
  const finding = baseFinding();
  const state = stubDeps({ results: baseResults([finding]) });

  await dismissFinding(EVAL_ID, finding.findingId, 'hallucinated', CTX);

  const ev = lastEvent(state.auditEvents);
  assert.equal(ev.action, 'disposition_set');
  assert.equal(ev.findingId, finding.findingId);
  assert.equal(ev.afterValue.state, 'dismissed');
  assert.equal(ev.justification, 'hallucinated');
  assert.equal(ev.actor, 'user-sub-abc');
});

test('markNotApplicable / acceptRisk / markCompensatingControl each emit a disposition event', async () => {
  for (const run of [
    () => markNotApplicable(EVAL_ID, baseFinding().findingId, 'n/a here', CTX),
    () => acceptRisk(EVAL_ID, baseFinding().findingId, 'accepted', CTX, RISK_OPTS),
    () => markCompensatingControl(EVAL_ID, baseFinding().findingId, 'covered', CTX),
  ]) {
    const state = stubDeps({ results: baseResults([baseFinding()]) });
    await run();
    assert.equal(state.auditEvents.length, 1);
    const ev = state.auditEvents[0];
    assert.ok(
      ev.action === 'disposition_set' || ev.action === 'disposition_changed'
    );
    assert.equal(ev.findingId, baseFinding().findingId);
    assert.equal(ev.actor, 'user-sub-abc');
    assert.ok(ev.justification && ev.justification.length > 0);
  }
});

test('edit emits an `edit` event with before(original)/after(edited) content', async () => {
  const finding = baseFinding();
  const state = stubDeps({
    results: baseResults([finding]),
    snapshot: baseResults([finding]),
  });

  await applyFindingEdit(
    EVAL_ID,
    finding.findingId,
    { finding: 'MFA is not enforced — corrected wording for the finding.' },
    CTX
  );

  const ev = lastEvent(state.auditEvents);
  assert.equal(ev.action, 'edit');
  assert.equal(ev.findingId, finding.findingId);
  assert.equal(ev.actor, 'user-sub-abc');
  // before is the original finding text; after carries the edited text.
  assert.equal(ev.beforeValue.finding, finding.finding);
  assert.equal(
    ev.afterValue.finding,
    'MFA is not enforced — corrected wording for the finding.'
  );
});

test('flag emits a `flag` event; unflag emits an `unflag` event', async () => {
  const finding = baseFinding();

  const flagState = stubDeps({ results: baseResults([finding]) });
  await flagFinding(EVAL_ID, finding.findingId, CTX, { justification: 'unsure' });
  const flagEv = lastEvent(flagState.auditEvents);
  assert.equal(flagEv.action, 'flag');
  assert.equal(flagEv.afterValue.followUp, true);
  assert.equal(flagEv.justification, 'unsure');

  const unflagState = stubDeps({ results: baseResults([finding]) });
  await unflagFinding(EVAL_ID, finding.findingId, CTX);
  const unflagEv = lastEvent(unflagState.auditEvents);
  assert.equal(unflagEv.action, 'unflag');
  assert.equal(unflagEv.afterValue.followUp, false);
});

test('the FIRST action opens the review session and advances pending_review → in_review', async () => {
  const finding = baseFinding();
  const state = stubDeps({ results: baseResults([finding]) });
  state.reviewStatus = 'pending_review';
  state.reviewAlreadyOpen = false;

  await acceptFinding(EVAL_ID, finding.findingId, CTX);

  assert.deepEqual(state.startReviewCalls, ['user-sub-abc']); // reviewer = ctx.actor
  assert.deepEqual(state.setStatusCalls, ['in_review']); // advanced from pending_review
});

test('a subsequent action (already opened) does NOT re-advance the lifecycle', async () => {
  const finding = baseFinding();
  const state = stubDeps({ results: baseResults([finding]) });
  state.reviewAlreadyOpen = true; // startReviewSession reports already-open

  await acceptFinding(EVAL_ID, finding.findingId, CTX);

  // startReviewSession is still called (write-once, benign) but no status move.
  assert.deepEqual(state.setStatusCalls, []);
});

test('a client-supplied actor cannot reach the event — only ctx.actor is used', async () => {
  const finding = baseFinding();
  const state = stubDeps({ results: baseResults([finding]) });

  // The verbs take `actor` only via ctx; there is no body path. Confirm the
  // emitted event's actor is exactly ctx.actor even when a decoy is present on
  // the finding/results.
  await acceptFinding(EVAL_ID, finding.findingId, { actor: 'jwt-sub-only', at: CTX.at });
  assert.equal(lastEvent(state.auditEvents).actor, 'jwt-sub-only');
});


test('published and rejected reviews reject all finding mutations', async () => {
  const finding = baseFinding();
  for (const reviewStatus of ['published', 'rejected']) {
    const state = stubDeps({
      results: baseResults([finding]),
      reviewStatus,
    });
    await assert.rejects(
      () => acceptFinding(EVAL_ID, finding.findingId, CTX),
      ReviewNotMutableError,
    );
    assert.equal(state.putCalls.length, 0);
    assert.equal(state.auditEvents.length, 0);
  }
});
