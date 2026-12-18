/**
 * Tests for review-record finding reconstruction
 * (pace-review-and-adjudication — Req 7.10, 5.3 / 5.4 / 5.5, 8.3).
 *
 * All offline, pure — no AWS, no I/O. Published RESULTS keeps counted gaps
 * (`open` and `risk_accepted`) and omits true exclusions. The review record
 * reconstructs N/A, compensated, and dismissed findings from the immutable
 * snapshot by stable findingId without duplicating counted findings.
 */

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { deriveFindingId } from './finding-id.js';
import type { Disposition } from './analysis-schema.js';
import type { AdjustableFinding } from './adjusted-verdict.js';
import { reconstructReviewFindings } from './review-record.js';

// --- fixtures --------------------------------------------------------------

function stamp(f: Omit<AdjustableFinding, 'findingId'>): AdjustableFinding {
  return { ...f, findingId: deriveFindingId(f) };
}

/** Open hard stop under A (survives review → stays in RESULTS.gaps). */
const GAP_A = stamp({
  framework: 'A',
  policyCitation: 'A-1',
  dimension: 'Access Control',
  severity: 'high',
  isMitigatable: false,
});

/** Dismissed gap under B (removed from the set — must NOT be recovered). */
const GAP_B = stamp({
  framework: 'B',
  policyCitation: 'B-1',
  dimension: 'Encryption',
  severity: 'high',
  isMitigatable: true,
});

/** Not-applicable gap under C (excluded-but-visible — MUST be recovered). */
const GAP_C = stamp({
  framework: 'C',
  policyCitation: 'C-1',
  dimension: 'Logging',
  severity: 'critical',
  isMitigatable: false,
});

function disposition(state: Disposition['state']): Disposition {
  return {
    state,
    justification: state === 'open' ? undefined : 'because',
    decidedBy: 'reviewer-1',
    decidedAt: '2025-01-01T00:00:00.000Z',
    followUp: false,
    editedFromOriginal: false,
    ...(state === 'risk_accepted'
      ? { authorityRef: 'AO-memo-test', expiry: '2099-12-31' }
      : {}),
  };
}

// --- published state: recover excluded, drop dismissed ---------------------

test('published state recovers all non-open dispositions (including dismissed) from the snapshot', () => {
  // RESULTS.gaps trimmed to open-only (just A); snapshot has all three.
  const union = reconstructReviewFindings({
    resultsGaps: [GAP_A],
    snapshotGaps: [GAP_A, GAP_B, GAP_C],
    dispositions: [
      { findingId: GAP_A.findingId!, disposition: disposition('open') },
      { findingId: GAP_B.findingId!, disposition: disposition('dismissed') },
      { findingId: GAP_C.findingId!, disposition: disposition('not_applicable') },
    ],
  });

  const ids = union.map((f) => f.findingId);
  // A (open) kept, C (not_applicable) recovered...
  assert.ok(ids.includes(GAP_A.findingId));
  assert.ok(ids.includes(GAP_C.findingId));
  // ...and B (dismissed) is NOW recovered too, for the audit record (Req 7.10).
  assert.ok(ids.includes(GAP_B.findingId));
  assert.equal(union.length, 3);
});

test('an all-dismissed evaluation still produces a non-empty record', () => {
  // The real-world case: every finding rejected, RESULTS.gaps empty. The record
  // must still show all of them (recovered from the snapshot) rather than a
  // blank page (Req 7.10).
  const union = reconstructReviewFindings({
    resultsGaps: [],
    snapshotGaps: [GAP_A, GAP_B, GAP_C],
    dispositions: [
      { findingId: GAP_A.findingId!, disposition: disposition('dismissed') },
      { findingId: GAP_B.findingId!, disposition: disposition('dismissed') },
      { findingId: GAP_C.findingId!, disposition: disposition('dismissed') },
    ],
  });
  assert.equal(union.length, 3);
});

test('risk_accepted remains in RESULTS while compensating control is recovered', () => {
  const union = reconstructReviewFindings({
    resultsGaps: [GAP_B],
    snapshotGaps: [GAP_B, GAP_C],
    dispositions: [
      { findingId: GAP_B.findingId!, disposition: disposition('risk_accepted') },
      { findingId: GAP_C.findingId!, disposition: disposition('compensating_control') },
    ],
  });
  assert.equal(union.length, 2);
  assert.equal(
    union.filter((finding) => finding.findingId === GAP_B.findingId).length,
    1
  );
});

// --- idempotence / no-op before publish ------------------------------------

test('no duplication when the finding is already in RESULTS.gaps (in-review)', () => {
  // Pre-publish: RESULTS.gaps still holds everything; snapshot mirrors it.
  const union = reconstructReviewFindings({
    resultsGaps: [GAP_A, GAP_B, GAP_C],
    snapshotGaps: [GAP_A, GAP_B, GAP_C],
    dispositions: [
      { findingId: GAP_C.findingId!, disposition: disposition('not_applicable') },
    ],
  });
  // Exactly the three results gaps, no duplicates.
  assert.equal(union.length, 3);
  const ids = new Set(union.map((f) => f.findingId));
  assert.equal(ids.size, 3);
});

test('empty snapshot recovers nothing', () => {
  const union = reconstructReviewFindings({
    resultsGaps: [GAP_A],
    snapshotGaps: [],
    dispositions: [
      { findingId: GAP_C.findingId!, disposition: disposition('not_applicable') },
    ],
  });
  assert.deepEqual(union.map((f) => f.findingId), [GAP_A.findingId]);
});

test('a snapshot finding with no disposition is not recovered', () => {
  const union = reconstructReviewFindings({
    resultsGaps: [],
    snapshotGaps: [GAP_C],
    dispositions: [],
  });
  assert.equal(union.length, 0);
});

// --- binding is by DERIVED id when findingId absent ------------------------

test('binds by derived id when findings carry no stamped findingId', () => {
  const bare: AdjustableFinding = {
    framework: 'C',
    policyCitation: 'C-1',
    dimension: 'Logging',
    severity: 'critical',
    isMitigatable: false,
  };
  const union = reconstructReviewFindings({
    resultsGaps: [],
    snapshotGaps: [bare],
    dispositions: [
      { findingId: deriveFindingId(bare), disposition: disposition('not_applicable') },
    ],
  });
  assert.equal(union.length, 1);
  assert.equal(union[0].framework, 'C');
});
