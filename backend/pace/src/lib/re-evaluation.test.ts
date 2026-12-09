/**
 * Unit + light property tests for re-evaluation re-attachment
 * (pace-review-and-adjudication task 12, Requirements 11.1 / 11.2 / 11.3).
 *
 * The functions under test are PURE (no DynamoDB, no AWS, no clock), so they
 * are exercised directly with the Node 20 built-in test runner — no module
 * mocking, no network, no credentials.
 *
 * What re-attachment MUST guarantee (and is asserted below):
 *   - Req 11.1: an IDENTICAL finding set re-attaches every prior disposition
 *     (all `matched`, nothing `unmatched`, nothing new).
 *   - Req 11.2: a REMOVED or CHANGED finding surfaces its prior disposition as
 *     `unmatched` (for re-review) — never discarded, never applied to a
 *     different finding.
 *   - No phantom disposition: an ADDED finding is a `newFinding` with no
 *     disposition invented for it.
 *   - Binding is by STABLE finding id, so reordering findings/dispositions
 *     changes nothing.
 */

import { test } from 'node:test';
import assert from 'node:assert/strict';

import { deriveFindingId } from './finding-id.js';
import type { Disposition } from './analysis-schema.js';
import type { DispositionRecord } from './dynamo-client.js';
import {
  partitionReattachment,
  buildReattachWrites,
  hasUnmatchedForReview,
  toReattachable,
  type ReattachableFinding,
} from './re-evaluation.js';
import type { AdjustableFinding } from './adjusted-verdict.js';

// --- fixtures --------------------------------------------------------------

const FIND_A: ReattachableFinding = {
  framework: 'CMMC',
  policyCitation: 'AC.L2-3.1.1',
  dimension: 'Access Control',
};
const FIND_B: ReattachableFinding = {
  framework: 'FedRAMP',
  policyCitation: 'SC-7',
  dimension: 'Boundary Protection',
};
const FIND_C: ReattachableFinding = {
  framework: 'NIST-800-171',
  policyCitation: '3.13.1',
  dimension: 'System Communications',
};

function idOf(f: ReattachableFinding): string {
  return f.findingId ?? deriveFindingId(f);
}

/** Build a stored disposition with the required attribution fields. */
function disposition(
  state: Disposition['state'],
  extra: Partial<Disposition> = {}
): Disposition {
  return {
    state,
    justification: state === 'open' ? undefined : 'signed off by the AO',
    decidedBy: 'reviewer-1',
    decidedAt: '2024-01-01T00:00:00.000Z',
    followUp: false,
    editedFromOriginal: false,
    ...(state === 'risk_accepted'
      ? { authorityRef: 'AO-memo-test', expiry: '2099-12-31' }
      : {}),
    ...extra,
  };
}

/** A prior disposition record bound to a finding by its STABLE id. */
function priorFor(
  finding: ReattachableFinding,
  state: Disposition['state'],
  extra: Partial<Disposition> = {}
): DispositionRecord {
  return { findingId: idOf(finding), disposition: disposition(state, extra) };
}

// ---------------------------------------------------------------------------
// Req 11.1 — identical finding set re-attaches every prior disposition
// ---------------------------------------------------------------------------

test('identical finding set: every prior disposition is matched (Req 11.1)', () => {
  const prior = [
    priorFor(FIND_A, 'risk_accepted'),
    priorFor(FIND_B, 'not_applicable'),
    priorFor(FIND_C, 'open'),
  ];
  const current = [FIND_A, FIND_B, FIND_C];

  const plan = partitionReattachment(prior, current);

  assert.equal(plan.matched.length, 3, 'all three re-attach');
  assert.equal(plan.unmatched.length, 0, 'nothing surfaced for re-review');
  assert.equal(plan.newFindings.length, 0, 'no new findings');

  // The matched dispositions carry forward VERBATIM, bound to the same ids.
  const matchedIds = new Set(plan.matched.map((m) => m.findingId));
  assert.ok(matchedIds.has(idOf(FIND_A)));
  assert.ok(matchedIds.has(idOf(FIND_B)));
  assert.ok(matchedIds.has(idOf(FIND_C)));
  const a = plan.matched.find((m) => m.findingId === idOf(FIND_A));
  assert.equal(a?.disposition.state, 'risk_accepted');
  assert.equal(a?.disposition.justification, 'signed off by the AO');
});

test('re-attach preserves required authority/expiry on a risk acceptance (Req 11.1)', () => {
  const prior = [
    priorFor(FIND_A, 'risk_accepted', {
      authorityRef: 'AO-memo-42',
      expiry: '2099-12-31',
    }),
  ];
  const plan = partitionReattachment(prior, [FIND_A]);
  assert.equal(plan.matched.length, 1);
  assert.equal(plan.matched[0].disposition.authorityRef, 'AO-memo-42');
  assert.equal(plan.matched[0].disposition.expiry, '2099-12-31');
});

// ---------------------------------------------------------------------------
// Req 11.2 — a removed/changed finding surfaces its disposition for re-review
// ---------------------------------------------------------------------------

test('removed finding: its prior disposition is unmatched, not discarded (Req 11.2)', () => {
  const prior = [
    priorFor(FIND_A, 'risk_accepted'),
    priorFor(FIND_B, 'not_applicable'),
  ];
  // FIND_B no longer appears in the re-run.
  const current = [FIND_A];

  const plan = partitionReattachment(prior, current);

  assert.equal(plan.matched.length, 1, 'A re-attaches');
  assert.equal(plan.matched[0].findingId, idOf(FIND_A));

  // B is surfaced for re-review — preserved verbatim, NOT dropped.
  assert.equal(plan.unmatched.length, 1);
  assert.equal(plan.unmatched[0].findingId, idOf(FIND_B));
  assert.equal(plan.unmatched[0].disposition.state, 'not_applicable');
  assert.equal(plan.unmatched[0].disposition.justification, 'signed off by the AO');
});

test('changed finding: prior disposition surfaces as unmatched, never misapplied (Req 11.2)', () => {
  // The reviewer accepted the risk on FIND_A last run. In the re-run the AI
  // rephrased that finding (its citation changed → new stable id), so it does
  // not match. The prior decision must NOT silently attach to the rephrased
  // finding — it must surface for re-review.
  const prior = [priorFor(FIND_A, 'risk_accepted')];

  const CHANGED_A: ReattachableFinding = {
    ...FIND_A,
    policyCitation: 'AC.L2-3.1.2', // different citation → different id
  };
  const current = [CHANGED_A];

  const plan = partitionReattachment(prior, current);

  // The prior risk acceptance did not carry over.
  assert.equal(plan.matched.length, 0, 'no re-attach onto a different finding');
  assert.equal(plan.unmatched.length, 1, 'prior decision surfaced for re-review');
  assert.equal(plan.unmatched[0].findingId, idOf(FIND_A));

  // The rephrased finding is treated as new (no phantom disposition).
  assert.equal(plan.newFindings.length, 1);
  assert.equal(plan.newFindings[0].findingId, idOf(CHANGED_A));

  // Crucially, the prior disposition's id is NOT the changed finding's id.
  assert.notEqual(plan.unmatched[0].findingId, plan.newFindings[0].findingId);
});

// ---------------------------------------------------------------------------
// No phantom disposition — an added finding gets none
// ---------------------------------------------------------------------------

test('added finding: it is a newFinding with no disposition invented', () => {
  const prior = [priorFor(FIND_A, 'open')];
  // FIND_B is brand new this run.
  const current = [FIND_A, FIND_B];

  const plan = partitionReattachment(prior, current);

  assert.equal(plan.matched.length, 1);
  assert.equal(plan.matched[0].findingId, idOf(FIND_A));
  assert.equal(plan.unmatched.length, 0);

  // B is new — present in newFindings, and NO disposition exists for it.
  assert.equal(plan.newFindings.length, 1);
  assert.equal(plan.newFindings[0].findingId, idOf(FIND_B));
  const writes = buildReattachWrites(plan);
  assert.ok(
    !writes.some((w) => w.findingId === idOf(FIND_B)),
    'no phantom disposition is written for a brand-new finding'
  );
});

test('empty prior dispositions: all current findings are new, nothing matched/unmatched', () => {
  const plan = partitionReattachment([], [FIND_A, FIND_B]);
  assert.equal(plan.matched.length, 0);
  assert.equal(plan.unmatched.length, 0);
  assert.equal(plan.newFindings.length, 2);
});

test('empty current findings: every prior disposition is unmatched (nothing recurred)', () => {
  const prior = [priorFor(FIND_A, 'dismissed'), priorFor(FIND_B, 'risk_accepted')];
  const plan = partitionReattachment(prior, []);
  assert.equal(plan.matched.length, 0);
  assert.equal(plan.unmatched.length, 2);
  assert.equal(plan.newFindings.length, 0);
});

// ---------------------------------------------------------------------------
// Binding is by stable id — order-independence
// ---------------------------------------------------------------------------

test('reordering findings and dispositions does not change the partition', () => {
  const prior = [
    priorFor(FIND_A, 'risk_accepted'),
    priorFor(FIND_B, 'not_applicable'),
    priorFor(FIND_C, 'open'),
  ];
  const forward = partitionReattachment(prior, [FIND_A, FIND_B, FIND_C]);
  const reversed = partitionReattachment(
    [...prior].reverse(),
    [FIND_C, FIND_B, FIND_A]
  );

  const ids = (xs: Array<{ findingId: string }>) =>
    new Set(xs.map((x) => x.findingId));
  assert.deepEqual(ids(forward.matched), ids(reversed.matched));
  assert.deepEqual(ids(forward.unmatched), ids(reversed.unmatched));
  assert.deepEqual(ids(forward.newFindings), ids(reversed.newFindings));
});

test('matching uses a pre-stamped findingId when present (never array position)', () => {
  // A prior disposition bound to a stamped id re-attaches to a current finding
  // carrying the SAME stamped id, even if its tuple would derive differently.
  const stamped: ReattachableFinding = { ...FIND_A, findingId: 'stamped-xyz' };
  const prior: DispositionRecord[] = [
    { findingId: 'stamped-xyz', disposition: disposition('risk_accepted') },
  ];
  const plan = partitionReattachment(prior, [stamped]);
  assert.equal(plan.matched.length, 1);
  assert.equal(plan.matched[0].findingId, 'stamped-xyz');
  assert.equal(plan.unmatched.length, 0);
  assert.equal(plan.newFindings.length, 0);
});

// ---------------------------------------------------------------------------
// buildReattachWrites / hasUnmatchedForReview / toReattachable
// ---------------------------------------------------------------------------

test('buildReattachWrites carries forward ONLY matched dispositions', () => {
  const prior = [
    priorFor(FIND_A, 'risk_accepted'),
    priorFor(FIND_B, 'not_applicable'), // will be unmatched (removed)
  ];
  const plan = partitionReattachment(prior, [FIND_A]);
  const writes = buildReattachWrites(plan);

  assert.equal(writes.length, 1, 'only the matched decision is written');
  assert.equal(writes[0].findingId, idOf(FIND_A));
  assert.equal(writes[0].disposition.state, 'risk_accepted');
  // The unmatched (removed) decision is POINTEDLY excluded from the writes.
  assert.ok(!writes.some((w) => w.findingId === idOf(FIND_B)));
});

test('hasUnmatchedForReview reflects whether any prior decision needs re-review', () => {
  const clean = partitionReattachment([priorFor(FIND_A, 'open')], [FIND_A]);
  assert.equal(hasUnmatchedForReview(clean), false);

  const dirty = partitionReattachment([priorFor(FIND_A, 'risk_accepted')], [FIND_B]);
  assert.equal(hasUnmatchedForReview(dirty), true);
});

test('toReattachable projects an AdjustableFinding to the matcher shape', () => {
  const adjustable: AdjustableFinding = {
    framework: 'CMMC',
    policyCitation: 'AC.L2-3.1.1',
    dimension: 'Access Control',
    severity: 'high',
    isMitigatable: false,
  };
  const r = toReattachable(adjustable);
  // Same identifying tuple → same derived id as the raw finding.
  assert.equal(deriveFindingId(r), deriveFindingId(adjustable));
  const stamped = toReattachable({ ...adjustable, findingId: 'abc' });
  assert.equal(stamped.findingId, 'abc');
});

// ---------------------------------------------------------------------------
// Light property-style checks (built-in runner only, no PBT dependency).
// Invariants over randomized partitions:
//   (1) matched ∪ unmatched == every prior disposition (nothing lost);
//   (2) matched-target ∪ newFindings == every current finding (nothing invented);
//   (3) matched and unmatched finding-id sets are disjoint.
// ---------------------------------------------------------------------------

function tupleToken(seed: number, salt: string): string {
  const alphabet = 'ABCDEFghijkl0123-._';
  let out = '';
  let x = ((seed * 2654435761) ^ salt.charCodeAt(0)) >>> 0;
  const len = 1 + (x % 8);
  for (let i = 0; i < len; i++) {
    x = (x * 1103515245 + 12345) >>> 0;
    out += alphabet[x % alphabet.length];
  }
  return out;
}

function randomFinding(seed: number): ReattachableFinding {
  return {
    framework: tupleToken(seed, 'f'),
    policyCitation: tupleToken(seed, 'p'),
    dimension: tupleToken(seed, 'd'),
  };
}

test('property: nothing lost, nothing invented, matched/unmatched disjoint', () => {
  for (let i = 0; i < 300; i++) {
    // Build a pool of distinct findings.
    const pool: ReattachableFinding[] = [];
    const poolIds = new Set<string>();
    for (let j = 0; j < 6; j++) {
      const f = randomFinding(i * 11 + j);
      const id = idOf(f);
      if (!poolIds.has(id)) {
        poolIds.add(id);
        pool.push(f);
      }
    }

    // Prior dispositions cover a subset; current findings are another subset.
    const x = (i * 2654435761) >>> 0;
    const prior: DispositionRecord[] = pool
      .filter((_, idx) => ((x >> idx) & 1) === 1)
      .map((f) => priorFor(f, 'risk_accepted'));
    const current = pool.filter((_, idx) => ((x >> (idx + 3)) & 1) === 1);

    const plan = partitionReattachment(prior, current);

    // (1) every prior disposition ends up matched XOR unmatched.
    assert.equal(
      plan.matched.length + plan.unmatched.length,
      prior.length,
      'no prior disposition is lost or duplicated'
    );

    // (2) every current finding is either a matched target or a newFinding.
    const currentIds = new Set(current.map(idOf));
    const matchedTargetIds = new Set(plan.matched.map((m) => m.findingId));
    const newIds = new Set(plan.newFindings.map((n) => n.findingId));
    assert.equal(
      matchedTargetIds.size + newIds.size,
      currentIds.size,
      'every current finding is accounted for exactly once (no phantom, none dropped)'
    );

    // (3) matched and unmatched id sets are disjoint.
    const unmatchedIds = new Set(plan.unmatched.map((u) => u.findingId));
    for (const id of matchedTargetIds) {
      assert.ok(!unmatchedIds.has(id), 'an id is never both matched and unmatched');
    }
  }
});
