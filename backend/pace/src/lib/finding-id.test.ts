// Unit + light property tests for stable finding identity (task 3,
// Requirements 3.1 / 3.2).
//
// The functions under test are pure (a sha256 of a canonicalized tuple), so
// they are exercised directly — no DynamoDB round-trip, no AWS credentials,
// no network, no module mocking (Node 20 built-in test runner).
//
// What identity MUST guarantee (and is asserted below):
//   - DETERMINISM: same (framework, policyCitation, dimension) -> same id,
//     every call and across processes. Pinned with a golden hash so a change
//     to the hashing algorithm or canonicalization is caught.
//   - DISTINCTNESS: changing ANY of the three fields changes the id; a char
//     moved across a field boundary changes the id (delimiter is safe).
//   - NORMALIZATION: inputs differing only by trim/collapsible whitespace (or
//     Unicode form) collide intentionally; inputs differing by CASE in the
//     citation do NOT (case is meaningful).
//   - The stamping/lookup helpers stamp every gap and round-trip id -> gap,
//     which is the "reference by id, not array position" primitive.
import { test } from 'node:test';
import assert from 'node:assert/strict';

import {
  deriveFindingId,
  canonicalizeField,
  withFindingId,
  attachFindingIds,
  indexFindingsById,
  FindingIdentity,
} from './finding-id.js';

// A single known finding whose id is pinned as a golden value. If the hash
// algorithm or the canonicalization rule ever changes, this test fails —
// which is the point: identity is a durable contract, not an implementation
// detail that can drift silently.
const GOLDEN_INPUT: FindingIdentity = {
  framework: 'CMMC',
  policyCitation: 'AC.L2-3.1.1',
  dimension: 'Access Control',
};
// Computed once with:
//   sha256("CMMC\nAC.L2-3.1.1\nAccess Control")  (lowercase hex)
const GOLDEN_ID =
  'b09509442d5b226786107e13e13257d868e5432f112019630d5416484b78073f'; // pragma: allowlist secret

// ---------------------------------------------------------------------------
// Determinism
// ---------------------------------------------------------------------------

test('deriveFindingId is deterministic: same tuple -> same id (repeated calls)', () => {
  const a = deriveFindingId(GOLDEN_INPUT);
  const b = deriveFindingId({ ...GOLDEN_INPUT });
  assert.equal(a, b);
});

test('deriveFindingId matches the pinned golden hash (catches algo/canonicalization drift)', () => {
  // A stable, process-independent value: the same across machines and runs,
  // which is exactly what lets re-evaluation (task 12) re-attach dispositions.
  assert.equal(deriveFindingId(GOLDEN_INPUT), GOLDEN_ID);
});

test('deriveFindingId yields a lowercase-hex sha256 (64 hex chars)', () => {
  assert.match(deriveFindingId(GOLDEN_INPUT), /^[0-9a-f]{64}$/);
});

// ---------------------------------------------------------------------------
// Distinctness — changing any field changes the id
// ---------------------------------------------------------------------------

test('changing the framework changes the id', () => {
  assert.notEqual(
    deriveFindingId(GOLDEN_INPUT),
    deriveFindingId({ ...GOLDEN_INPUT, framework: 'FedRAMP' }),
  );
});

test('changing the policyCitation changes the id', () => {
  assert.notEqual(
    deriveFindingId(GOLDEN_INPUT),
    deriveFindingId({ ...GOLDEN_INPUT, policyCitation: 'AC.L2-3.1.2' }),
  );
});

test('changing the dimension changes the id', () => {
  assert.notEqual(
    deriveFindingId(GOLDEN_INPUT),
    deriveFindingId({ ...GOLDEN_INPUT, dimension: 'Audit and Accountability' }),
  );
});

// ---------------------------------------------------------------------------
// Field-boundary safety — a char moved across a boundary must NOT collide.
// These are the three near-collision cases that prove the "\n" delimiter is
// unambiguous (a field can never contain a newline post-normalization).
// ---------------------------------------------------------------------------

test('near-collision: moving a char across framework|citation boundary is distinct', () => {
  const left: FindingIdentity = { framework: 'AB', policyCitation: 'C', dimension: 'D' };
  const right: FindingIdentity = { framework: 'A', policyCitation: 'BC', dimension: 'D' };
  assert.notEqual(deriveFindingId(left), deriveFindingId(right));
});

test('near-collision: moving a char across citation|dimension boundary is distinct', () => {
  const left: FindingIdentity = { framework: 'A', policyCitation: 'BC', dimension: 'D' };
  const right: FindingIdentity = { framework: 'A', policyCitation: 'B', dimension: 'CD' };
  assert.notEqual(deriveFindingId(left), deriveFindingId(right));
});

test('near-collision: a delimiter-shaped rearrangement of all three is distinct', () => {
  const a: FindingIdentity = { framework: 'A', policyCitation: 'B', dimension: 'CD' };
  const b: FindingIdentity = { framework: 'A', policyCitation: 'BC', dimension: 'D' };
  const c: FindingIdentity = { framework: 'AB', policyCitation: 'C', dimension: 'D' };
  const ids = new Set([deriveFindingId(a), deriveFindingId(b), deriveFindingId(c)]);
  assert.equal(ids.size, 3, 'all three boundary rearrangements are distinct');
});

// ---------------------------------------------------------------------------
// Normalization — the documented rules (whitespace/Unicode collide, case does not)
// ---------------------------------------------------------------------------

test('whitespace-only differences (lead/trail/collapsible) produce the SAME id', () => {
  const messy: FindingIdentity = {
    framework: '  CMMC  ',
    policyCitation: 'AC.L2-3.1.1',
    dimension: 'Access   Control', // collapsible internal run
  };
  assert.equal(deriveFindingId(messy), deriveFindingId(GOLDEN_INPUT));
});

test('tab/newline in a field collapse to a single space (same id)', () => {
  const messy: FindingIdentity = {
    framework: 'CMMC',
    policyCitation: 'AC.L2-3.1.1',
    dimension: 'Access\t\nControl',
  };
  assert.equal(deriveFindingId(messy), deriveFindingId(GOLDEN_INPUT));
});

test('Unicode NFC-equivalent forms produce the SAME id', () => {
  // "é" as a single code point (NFC) vs "e" + combining acute (NFD) are the
  // same character; canonicalization normalizes both to NFC before hashing.
  const nfc: FindingIdentity = { framework: 'Fran\u00e7ais\u00e9', policyCitation: 'X', dimension: 'Y' };
  const nfd: FindingIdentity = { framework: 'Franc\u0327ais\u0065\u0301', policyCitation: 'X', dimension: 'Y' };
  assert.equal(deriveFindingId(nfc), deriveFindingId(nfd));
});

test('case differences in the citation produce DIFFERENT ids (case is meaningful)', () => {
  // Control ids/citations are case-significant — folding case would merge
  // genuinely distinct findings, so it is deliberately NOT applied.
  assert.notEqual(
    deriveFindingId(GOLDEN_INPUT),
    deriveFindingId({ ...GOLDEN_INPUT, policyCitation: 'ac.l2-3.1.1' }),
  );
});

test('canonicalizeField applies exactly trim + inner-whitespace-collapse + NFC', () => {
  assert.equal(canonicalizeField('  a   b\tc\n d  '), 'a b c d');
  assert.equal(canonicalizeField('NoChange'), 'NoChange'); // case preserved
});

// ---------------------------------------------------------------------------
// Stamping + lookup helpers — reference by id, not array position
// ---------------------------------------------------------------------------

interface Gap extends FindingIdentity {
  finding: string;
  severity: string;
}

const gaps: Gap[] = [
  { framework: 'CMMC', policyCitation: 'AC.L2-3.1.1', dimension: 'Access Control', finding: 'g1', severity: 'high' },
  { framework: 'FedRAMP', policyCitation: 'SC-7', dimension: 'Boundary', finding: 'g2', severity: 'critical' },
  { framework: 'NIST-800-171', policyCitation: '3.13.1', dimension: 'System Comms', finding: 'g3', severity: 'medium' },
];

test('withFindingId stamps the derived id and does not mutate the input', () => {
  const original = { ...gaps[0] };
  const stamped = withFindingId(gaps[0]);
  assert.equal(stamped.findingId, deriveFindingId(gaps[0]));
  assert.equal((gaps[0] as Gap & { findingId?: string }).findingId, undefined);
  assert.deepEqual(gaps[0], original, 'input gap is untouched');
});

test('withFindingId overwrites any pre-existing (untrusted) id with the server-derived one', () => {
  const spoofed = { ...gaps[0], findingId: 'attacker-supplied' };
  const stamped = withFindingId(spoofed);
  assert.equal(stamped.findingId, deriveFindingId(gaps[0]));
  assert.notEqual(stamped.findingId, 'attacker-supplied');
});

test('attachFindingIds stamps EVERY gap with its derived id', () => {
  const stamped = attachFindingIds(gaps);
  assert.equal(stamped.length, gaps.length);
  for (let i = 0; i < gaps.length; i++) {
    assert.equal(stamped[i].findingId, deriveFindingId(gaps[i]));
  }
});

test('indexFindingsById round-trips: id -> the right gap', () => {
  const index = indexFindingsById(gaps);
  for (const gap of gaps) {
    const looked = index.get(deriveFindingId(gap));
    assert.equal(looked, gap, 'the id resolves back to its own gap');
  }
  assert.equal(index.size, gaps.length, 'distinct gaps produce distinct ids');
});

test('re-attach scenario: two runs producing the same tuple get the same id', () => {
  // The property task 12 relies on: a finding produced in an earlier run and
  // the same finding produced in a re-run share an id, so a disposition
  // recorded against the first re-attaches to the second.
  const run1: FindingIdentity = { framework: 'CMMC', policyCitation: 'AC.L2-3.1.1', dimension: 'Access Control' };
  const run2: FindingIdentity = { framework: 'CMMC', policyCitation: 'AC.L2-3.1.1', dimension: 'Access Control' };
  assert.equal(deriveFindingId(run1), deriveFindingId(run2));
});

// ---------------------------------------------------------------------------
// Light property-style checks (built-in runner only, no PBT dependency).
// Real invariants: (a) determinism holds over randomized inputs; (b) distinct
// canonical tuples yield distinct ids. A bounded loop of randomized cases is
// sufficient here and adds no new dependency.
// ---------------------------------------------------------------------------

function randomToken(seed: number): string {
  // Cheap deterministic-per-seed token generator (letters + digits + spaces),
  // kept ASCII so canonicalization behaviour is easy to reason about.
  const alphabet = 'ABCDEFghijkl0123 -._';
  let out = '';
  let x = (seed * 2654435761) >>> 0;
  const len = 1 + (x % 12);
  for (let i = 0; i < len; i++) {
    x = (x * 1103515245 + 12345) >>> 0;
    out += alphabet[x % alphabet.length];
  }
  return out;
}

test('property: determinism holds over many randomized tuples', () => {
  for (let i = 0; i < 500; i++) {
    const tuple: FindingIdentity = {
      framework: randomToken(i * 3 + 1),
      policyCitation: randomToken(i * 3 + 2),
      dimension: randomToken(i * 3 + 3),
    };
    assert.equal(deriveFindingId(tuple), deriveFindingId({ ...tuple }));
  }
});

test('property: distinct canonical tuples yield distinct ids (no collisions in sample)', () => {
  const seen = new Map<string, string>(); // id -> canonical key
  for (let i = 0; i < 500; i++) {
    const tuple: FindingIdentity = {
      framework: randomToken(i * 7 + 11),
      policyCitation: randomToken(i * 7 + 13),
      dimension: randomToken(i * 7 + 17),
    };
    // Canonical key mirrors deriveFindingId's own normalization so that two
    // tuples that SHOULD share an id are not counted as a false collision.
    const canonicalKey = [
      canonicalizeField(tuple.framework),
      canonicalizeField(tuple.policyCitation),
      canonicalizeField(tuple.dimension),
    ].join('\u0000');
    const id = deriveFindingId(tuple);
    const prior = seen.get(id);
    if (prior !== undefined) {
      assert.equal(prior, canonicalKey, `id collision for distinct tuples: ${id}`);
    } else {
      seen.set(id, canonicalKey);
    }
  }
});
