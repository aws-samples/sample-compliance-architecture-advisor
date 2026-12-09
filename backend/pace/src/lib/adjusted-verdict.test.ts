/**
 * Tests for the per-framework adjusted-verdict computation
 * (pace-review-and-adjudication task 6, Requirements 8.1 / 8.2 / 8.3 / 8.4).
 *
 * All offline, pure — no AWS, no I/O. The headline is the three-framework
 * worked example (Req 8.1/8.4): a legitimate gap under A stays counted, a
 * dismissed gap under B goes green, an N/A gap under C goes green — each
 * framework computed independently.
 */

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { deriveFindingId } from './finding-id.js';
import type { Disposition } from './analysis-schema.js';
import {
  computeRawMatrix,
  computeAdjustedMatrix,
  computeReviewMatrices,
  type AdjustableFinding,
  type FindingDisposition,
} from './adjusted-verdict.js';

// --- fixtures --------------------------------------------------------------

/** A legitimate hard stop under Framework A — non-mitigatable high. */
const GAP_A: AdjustableFinding = {
  framework: 'A',
  policyCitation: 'A-1',
  dimension: 'Access Control',
  severity: 'high',
  isMitigatable: false, // hard stop → not_approved while it counts
};

/** An incorrect (to-be-dismissed) gap under Framework B — mitigatable high. */
const GAP_B: AdjustableFinding = {
  framework: 'B',
  policyCitation: 'B-1',
  dimension: 'Encryption',
  severity: 'high',
  isMitigatable: true, // mitigatable → conditionally_approved while it counts
};

/** An inapplicable gap under Framework C — non-mitigatable critical. */
const GAP_C: AdjustableFinding = {
  framework: 'C',
  policyCitation: 'C-1',
  dimension: 'Logging',
  severity: 'critical',
  isMitigatable: false, // hard stop → not_approved while it counts
};

function idOf(f: AdjustableFinding): string {
  return f.findingId ?? deriveFindingId(f);
}

function disposition(state: Disposition['state'], followUp = false): Disposition {
  return {
    state,
    justification: state === 'open' ? undefined : 'because',
    decidedBy: 'reviewer-1',
    decidedAt: '2025-01-01T00:00:00.000Z',
    followUp,
    editedFromOriginal: false,
    ...(state === 'risk_accepted'
      ? { authorityRef: 'AO-MEMO-TEST', expiry: '2099-12-31' }
      : {}),
  };
}

// --- THE WORKED EXAMPLE (the acceptance criterion) -------------------------

test('worked example: A stays flagged/real, B dismissed→green, C N/A→green — independently', () => {
  const findings = [GAP_A, GAP_B, GAP_C];
  // A confirmed open (a legitimate gap), B rejected (dismissed), C not
  // applicable. Dispositions bound by stable id.
  const dispositions: FindingDisposition[] = [
    { findingId: idOf(GAP_A), disposition: disposition('open') },
    { findingId: idOf(GAP_B), disposition: disposition('dismissed') },
    { findingId: idOf(GAP_C), disposition: disposition('not_applicable') },
  ];

  const { raw, adjusted } = computeReviewMatrices({
    rawFindings: findings,
    workingFindings: findings,
    dispositions,
  });

  // Adjusted: A reflects the real gap (non-mitigatable high → not_approved);
  // B recomputed WITHOUT its finding → approved; C likewise → approved.
  assert.equal(adjusted.A, 'not_approved');
  assert.equal(adjusted.B, 'approved');
  assert.equal(adjusted.C, 'approved');

  // Raw (no dispositions) differs where dispositions changed things:
  // B raw is its gap's verdict (conditionally_approved), adjusted is approved;
  // C raw is not_approved, adjusted is approved; A is unchanged.
  assert.equal(raw.A, 'not_approved');
  assert.equal(raw.B, 'conditionally_approved');
  assert.equal(raw.C, 'not_approved');
  assert.notEqual(raw.B, adjusted.B);
  assert.notEqual(raw.C, adjusted.C);
});

test('fixing B does not touch A or C (independence)', () => {
  const findings = [GAP_A, GAP_B, GAP_C];

  // Before: nothing adjudicated → all count.
  const before = computeAdjustedMatrix(findings, []);
  assert.equal(before.A, 'not_approved');
  assert.equal(before.B, 'conditionally_approved');
  assert.equal(before.C, 'not_approved');

  // Dismiss ONLY B.
  const after = computeAdjustedMatrix(findings, [
    { findingId: idOf(GAP_B), disposition: disposition('dismissed') },
  ]);
  // B flips to approved; A and C are byte-for-byte unchanged.
  assert.equal(after.B, 'approved');
  assert.equal(after.A, before.A);
  assert.equal(after.C, before.C);
});

// --- un-adjudicated default ------------------------------------------------

test('un-adjudicated finding defaults to counted (open)', () => {
  // No disposition at all → the finding still counts toward its framework.
  const adjusted = computeAdjustedMatrix([GAP_B], []);
  assert.equal(adjusted.B, 'conditionally_approved');

  // Even mixed with an adjudicated sibling, the undispositioned one counts.
  const mixed = computeAdjustedMatrix([GAP_A, GAP_B], [
    { findingId: idOf(GAP_A), disposition: disposition('not_applicable') },
  ]);
  assert.equal(mixed.A, 'approved'); // A excluded
  assert.equal(mixed.B, 'conditionally_approved'); // B still counts (no disp)
});

// --- flagged finding still counts ------------------------------------------

test('flagged finding stays open and still counts', () => {
  // A flag keeps state `open` with followUp=true — it must still count.
  const adjusted = computeAdjustedMatrix([GAP_C], [
    { findingId: idOf(GAP_C), disposition: disposition('open', true) },
  ]);
  assert.equal(adjusted.C, 'not_approved');
});

// --- excluded and counted disposition states -------------------------------

test('N/A, compensating control, and dismissed exclude a finding', () => {
  for (const state of [
    'not_applicable',
    'compensating_control',
    'dismissed',
  ] as const) {
    const adjusted = computeAdjustedMatrix([GAP_C], [
      { findingId: idOf(GAP_C), disposition: disposition(state) },
    ]);
    assert.equal(adjusted.C, 'approved', `${state} should exclude C's gap`);
  }
});

test('accepted risk remains counted for hard-stop and mitigatable findings', () => {
  const hardStop = computeAdjustedMatrix([GAP_C], [
    { findingId: idOf(GAP_C), disposition: disposition('risk_accepted') },
  ]);
  assert.equal(hardStop.C, 'not_approved');

  const mitigatable = computeAdjustedMatrix([GAP_B], [
    { findingId: idOf(GAP_B), disposition: disposition('risk_accepted') },
  ]);
  assert.equal(mitigatable.B, 'conditionally_approved');
});

// --- binding is by findingId, not position ---------------------------------

test('binding is by findingId, not array position (shuffled + unrelated disposition)', () => {
  const findings = [GAP_A, GAP_B, GAP_C];
  // Dispositions in a DIFFERENT order than the findings, plus an unrelated
  // disposition for a finding that isn't in the set. Only C should be excluded.
  const dispositions: FindingDisposition[] = [
    { findingId: 'unrelated-id-not-in-set', disposition: disposition('dismissed') },
    { findingId: idOf(GAP_C), disposition: disposition('not_applicable') },
    { findingId: idOf(GAP_B), disposition: disposition('open') },
  ];
  const adjusted = computeAdjustedMatrix(findings, dispositions);
  // A: no disp → counts (not_approved). B: open → counts (conditional).
  // C: not_applicable → excluded (approved). The unrelated disposition is
  // ignored — it never binds to any finding.
  assert.equal(adjusted.A, 'not_approved');
  assert.equal(adjusted.B, 'conditionally_approved');
  assert.equal(adjusted.C, 'approved');
});

test('a disposition bound to the wrong array slot would still find its finding by id', () => {
  // Prove position-independence directly: reverse the findings array; the
  // disposition keyed to GAP_B still excludes GAP_B, not whatever is at its
  // old index.
  const reversed = [GAP_C, GAP_B, GAP_A];
  const adjusted = computeAdjustedMatrix(reversed, [
    { findingId: idOf(GAP_B), disposition: disposition('dismissed') },
  ]);
  assert.equal(adjusted.B, 'approved'); // B excluded regardless of order
  assert.equal(adjusted.A, 'not_approved');
  assert.equal(adjusted.C, 'not_approved');
});

// --- raw is snapshot-sourced and unaffected by edits/dispositions ----------

test('raw matrix reflects the snapshot and is unaffected by edits to the working set', () => {
  const snapshotFindings = [GAP_B]; // AI original: mitigatable high
  // The working finding was edited to a hard stop — should NOT change raw.
  const editedWorking: AdjustableFinding = {
    ...GAP_B,
    isMitigatable: false,
  };

  const { raw, adjusted } = computeReviewMatrices({
    rawFindings: snapshotFindings,
    workingFindings: [editedWorking],
    dispositions: [],
  });

  // Raw is computed from the snapshot: still conditionally_approved.
  assert.equal(raw.B, 'conditionally_approved');
  // Adjusted reflects the edited working finding (now a hard stop) → not_approved.
  assert.equal(adjusted.B, 'not_approved');
});

test('raw matrix is unaffected by dispositions on the working set', () => {
  const findings = [GAP_C]; // non-mitigatable critical
  const raw = computeRawMatrix(findings);
  assert.equal(raw.C, 'not_approved');

  // Even if the working finding is dismissed, computeRawMatrix (snapshot) is
  // untouched — it takes no dispositions at all.
  const rawAgain = computeRawMatrix(findings);
  assert.equal(rawAgain.C, 'not_approved');
});

// --- accepted-risk-only framework remains noncompliant ---------------------

test('a framework whose only hard stop is accepted risk remains not approved', () => {
  const findings = [GAP_A];
  const adjusted = computeAdjustedMatrix(findings, [
    { findingId: idOf(GAP_A), disposition: disposition('risk_accepted') },
  ]);
  assert.ok('A' in adjusted);
  assert.equal(adjusted.A, 'not_approved');
});

// --- multiple findings per framework ---------------------------------------

test('a framework fails while any of its open findings is a hard stop', () => {
  const gap1: AdjustableFinding = { ...GAP_A, dimension: 'D1', policyCitation: 'A-1' };
  const gap2: AdjustableFinding = {
    framework: 'A',
    dimension: 'D2',
    policyCitation: 'A-2',
    severity: 'high',
    isMitigatable: false,
  };
  // Both open → not_approved.
  assert.equal(computeAdjustedMatrix([gap1, gap2], []).A, 'not_approved');
  // Exclude the hard stop gap2, gap1 (also a hard stop) still counts.
  const oneExcluded = computeAdjustedMatrix([gap1, gap2], [
    { findingId: idOf(gap2), disposition: disposition('not_applicable') },
  ]);
  assert.equal(oneExcluded.A, 'not_approved'); // gap1 still a hard stop
});

// ---------------------------------------------------------------------------
// buildAdjudicatedFrameworkVerdicts — the RESULTS write-back ROW recompute
// (badge-sync fix). Recomputes verdict + counts over the surviving OPEN
// findings; carries the raw summary through by framework name.
// ---------------------------------------------------------------------------

import { buildAdjudicatedFrameworkVerdicts } from './adjusted-verdict.js';
import type { FrameworkVerdict } from './adjusted-verdict.js';

/** A raw framework row as the AI produced it (carries the prose summary). */
function rawRow(over: Partial<FrameworkVerdict> = {}): FrameworkVerdict {
  return {
    framework: 'A',
    verdict: 'not_approved',
    gapCount: 1,
    mitigatableCount: 0,
    hardStopCount: 1,
    summary: 'Original AI summary for A.',
    ...over,
  };
}

test('a framework whose only open finding is a critical hard-stop → not_approved, hardStopCount 1', () => {
  const raw = [rawRow({ framework: 'A' })];
  const open: AdjustableFinding[] = [{ ...GAP_C, framework: 'A' }]; // critical, non-mitigatable
  const rows = buildAdjudicatedFrameworkVerdicts(raw, open);
  assert.equal(rows.length, 1);
  assert.equal(rows[0].framework, 'A');
  assert.equal(rows[0].verdict, 'not_approved');
  assert.equal(rows[0].gapCount, 1);
  assert.equal(rows[0].hardStopCount, 1);
  assert.equal(rows[0].mitigatableCount, 0);
});

test('a framework with no counted findings → approved, zero counts', () => {
  const raw = [rawRow({ framework: 'A', verdict: 'not_approved', hardStopCount: 1, gapCount: 1 })];
  // The hard stop was N/A or dismissed, so no counted findings remain.
  const rows = buildAdjudicatedFrameworkVerdicts(raw, []);
  assert.equal(rows.length, 1, 'the all-excluded framework still shows a row');
  assert.equal(rows[0].framework, 'A');
  assert.equal(rows[0].verdict, 'approved');
  assert.equal(rows[0].gapCount, 0);
  assert.equal(rows[0].hardStopCount, 0);
  assert.equal(rows[0].mitigatableCount, 0);
  // Prose summary is carried through unchanged even though the row went green.
  assert.equal(rows[0].summary, 'Original AI summary for A.');
});

test('a framework with a remaining mitigatable open gap → conditionally_approved, mitigatableCount ≥ 1', () => {
  const raw = [rawRow({ framework: 'B', verdict: 'conditionally_approved' })];
  const open: AdjustableFinding[] = [{ ...GAP_B, framework: 'B' }]; // high, mitigatable
  const rows = buildAdjudicatedFrameworkVerdicts(raw, open);
  assert.equal(rows[0].verdict, 'conditionally_approved');
  assert.ok(rows[0].mitigatableCount >= 1);
  assert.equal(rows[0].hardStopCount, 0);
  assert.equal(rows[0].gapCount, 1);
});

test('summary is carried through from the raw row by framework name', () => {
  const raw = [
    rawRow({ framework: 'A', summary: 'Summary A' }),
    rawRow({ framework: 'B', summary: 'Summary B' }),
  ];
  const open: AdjustableFinding[] = [{ ...GAP_B, framework: 'B' }];
  const rows = buildAdjudicatedFrameworkVerdicts(raw, open);
  const byFw = new Map(rows.map((r) => [r.framework, r]));
  assert.equal(byFw.get('A')!.summary, 'Summary A');
  assert.equal(byFw.get('B')!.summary, 'Summary B');
});

test('a framework present in raw but with no open findings still produces an approved row', () => {
  const raw = [rawRow({ framework: 'A' }), rawRow({ framework: 'B' })];
  // Only B has an open finding; A has none.
  const open: AdjustableFinding[] = [{ ...GAP_B, framework: 'B' }];
  const rows = buildAdjudicatedFrameworkVerdicts(raw, open);
  const byFw = new Map(rows.map((r) => [r.framework, r]));
  assert.ok(byFw.has('A'));
  assert.equal(byFw.get('A')!.verdict, 'approved');
  assert.equal(byFw.get('A')!.gapCount, 0);
  // Row order follows the raw rows.
  assert.deepEqual(rows.map((r) => r.framework), ['A', 'B']);
});

test('counts split mitigatable vs hard-stop over multiple open findings in one framework', () => {
  const raw = [rawRow({ framework: 'A' })];
  const open: AdjustableFinding[] = [
    { ...GAP_B, framework: 'A', policyCitation: 'A-1' }, // mitigatable high
    { ...GAP_C, framework: 'A', policyCitation: 'A-2' }, // non-mitigatable critical (hard stop)
    { ...GAP_B, framework: 'A', policyCitation: 'A-3' }, // mitigatable high
  ];
  const rows = buildAdjudicatedFrameworkVerdicts(raw, open);
  assert.equal(rows[0].gapCount, 3);
  assert.equal(rows[0].hardStopCount, 1);
  assert.equal(rows[0].mitigatableCount, 2);
  assert.equal(rows[0].verdict, 'not_approved'); // the hard stop fails the framework
});

test('a framework present only in open findings (not in raw rows) still gets a row, summary empty', () => {
  const raw: FrameworkVerdict[] = []; // no raw rows at all
  const open: AdjustableFinding[] = [{ ...GAP_B, framework: 'Z' }];
  const rows = buildAdjudicatedFrameworkVerdicts(raw, open);
  assert.equal(rows.length, 1);
  assert.equal(rows[0].framework, 'Z');
  assert.equal(rows[0].summary, '');
  assert.equal(rows[0].verdict, 'conditionally_approved');
});
