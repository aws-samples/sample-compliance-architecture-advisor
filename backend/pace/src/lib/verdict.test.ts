// Unit tests for the ONE canonical verdict rule (task 2.1).
//
// computeCanonicalVerdict is a pure function, so it is exercised directly
// with no DynamoDB round-trip, no AWS credentials, and no module mocking
// (Node 20 built-in test runner).
//
// The ladder under test:
//   - no gaps                               -> approved
//   - any NON-mitigatable critical/high gap -> not_approved (hard stop)
//   - else                                  -> conditionally_approved
//
// The key anti-regression is that a MITIGATABLE critical/high gap is
// conditionally_approved, NOT not_approved — that mitigatability-awareness
// is exactly the divergence this shared module fixes.
import { test } from 'node:test';
import assert from 'node:assert/strict';

import { computeCanonicalVerdict, VerdictInputFinding } from './verdict.js';

// Small builder: default isMitigatable=true (a fixable gap). Pass
// isMitigatable:false to model a genuine hard stop.
function findings(
  gaps: Array<{
    severity: 'critical' | 'high' | 'medium' | 'low';
    isMitigatable?: boolean;
  }>,
): VerdictInputFinding[] {
  return gaps.map((g) => ({
    severity: g.severity,
    isMitigatable: g.isMitigatable ?? true,
  }));
}

test('empty findings yields approved', () => {
  assert.equal(computeCanonicalVerdict([]), 'approved');
});

test('a non-mitigatable critical gap (hard stop) yields not_approved', () => {
  assert.equal(
    computeCanonicalVerdict(findings([{ severity: 'critical', isMitigatable: false }])),
    'not_approved',
  );
});

test('a non-mitigatable high gap (hard stop) yields not_approved', () => {
  assert.equal(
    computeCanonicalVerdict(findings([{ severity: 'high', isMitigatable: false }])),
    'not_approved',
  );
});

test('a MITIGATABLE critical gap yields conditionally_approved (not not_approved)', () => {
  // Anti-regression: a fixable-with-config critical is the conditional
  // case — mitigatability keeps it out of the hard-stop bucket.
  assert.equal(
    computeCanonicalVerdict(findings([{ severity: 'critical', isMitigatable: true }])),
    'conditionally_approved',
  );
});

test('a MITIGATABLE high gap yields conditionally_approved (not not_approved)', () => {
  assert.equal(
    computeCanonicalVerdict(findings([{ severity: 'high', isMitigatable: true }])),
    'conditionally_approved',
  );
});

test('only medium/low gaps (any mitigatability) yield conditionally_approved', () => {
  assert.equal(
    computeCanonicalVerdict(findings([{ severity: 'medium' }])),
    'conditionally_approved',
  );
  assert.equal(
    computeCanonicalVerdict(findings([{ severity: 'low' }])),
    'conditionally_approved',
  );
  assert.equal(
    computeCanonicalVerdict(
      findings([
        { severity: 'medium', isMitigatable: false },
        { severity: 'low', isMitigatable: true },
      ]),
    ),
    'conditionally_approved',
  );
});

test('a non-mitigatable medium/low is still conditionally_approved (only crit/high hard-stop)', () => {
  // Only critical/high hard-stops fail a service; a non-mitigatable
  // medium or low does not.
  assert.equal(
    computeCanonicalVerdict(findings([{ severity: 'medium', isMitigatable: false }])),
    'conditionally_approved',
  );
  assert.equal(
    computeCanonicalVerdict(findings([{ severity: 'low', isMitigatable: false }])),
    'conditionally_approved',
  );
});

test('one non-mitigatable high among mitigatable/low gaps yields not_approved', () => {
  assert.equal(
    computeCanonicalVerdict(
      findings([
        { severity: 'low', isMitigatable: true },
        { severity: 'high', isMitigatable: false },
        { severity: 'critical', isMitigatable: true },
      ]),
    ),
    'not_approved',
  );
});

// ---------------------------------------------------------------------------
// Task 2.3 — CONFIRMATION that the adjusted verdict REUSES the one canonical
// rule over the adjudicated (surviving `open`) finding set, not a new rule
// (Requirement 2.3). These tests exercise the thin `computeAdjustedVerdict`
// and `computeAdjustedVerdictByFramework` filter/group helpers, which both
// delegate to `computeCanonicalVerdict`. No disposition model or storage is
// involved here — "excluded" is modelled purely as "not open" via a predicate,
// exactly as task 6 will supply from the real disposition model.
import {
  computeAdjustedVerdict,
  computeAdjustedVerdictByFramework,
  CanonicalVerdict,
} from './verdict.js';

// The design's worked example: one evaluation, three frameworks, three
// outcomes. Each finding carries a framework tag and an `open` flag standing
// in for its (future) disposition:
//   A = legitimate gap        -> stays open        (a real, non-mitigatable hard stop)
//   B = incorrect assessment  -> dismissed         -> not open (excluded)
//   C = not applicable        -> not_applicable    -> not open (excluded)
interface ReviewFinding extends VerdictInputFinding {
  framework: 'A' | 'B' | 'C';
  open: boolean;
}

const workedExample: ReviewFinding[] = [
  // Framework A: a genuine hard stop that the reviewer accepts (stays open).
  { framework: 'A', severity: 'high', isMitigatable: false, open: true },
  // Framework B: an incorrect finding the reviewer dismisses (excluded).
  //   Raw, it would also be a hard stop — proving exclusion changes the math.
  { framework: 'B', severity: 'critical', isMitigatable: false, open: false },
  // Framework C: an inapplicable finding marked N/A (excluded).
  { framework: 'C', severity: 'high', isMitigatable: false, open: false },
];

const isOpen = (f: ReviewFinding) => f.open;
const getFramework = (f: ReviewFinding) => f.framework;

test('adjusted verdict is the canonical rule over ONLY the surviving open findings', () => {
  // The adjusted verdict must equal computeCanonicalVerdict of the filtered
  // set — i.e. it is the SAME rule, just over fewer findings.
  const surviving = workedExample.filter(isOpen);
  assert.equal(
    computeAdjustedVerdict(workedExample, isOpen),
    computeCanonicalVerdict(surviving),
    'adjusted must delegate to the one canonical rule over the open subset',
  );
  // Concretely: only A survives, and A is a non-mitigatable high hard stop.
  assert.equal(computeAdjustedVerdict(workedExample, isOpen), 'not_approved');
});

test('RAW verdict (all findings) can differ from ADJUSTED verdict (open only)', () => {
  // Raw = canonical rule over EVERYTHING (nothing excluded). Here raw is
  // not_approved because of B and C too; the point is raw is preserved as a
  // distinct computation over the full set, while adjusted runs the same rule
  // over a different (smaller) set. Demonstrate a case where they diverge in
  // VALUE: if A is instead dismissed and only a mitigatable B survives.
  const raw = computeCanonicalVerdict(workedExample);
  assert.equal(raw, 'not_approved'); // full set has non-mitigatable crit/high

  const altFindings: ReviewFinding[] = [
    // A: non-mitigatable high, but DISMISSED (excluded from adjusted).
    { framework: 'A', severity: 'high', isMitigatable: false, open: false },
    // B: mitigatable high, stays open.
    { framework: 'B', severity: 'high', isMitigatable: true, open: true },
  ];
  const altRaw = computeCanonicalVerdict(altFindings);
  const altAdjusted = computeAdjustedVerdict(altFindings, isOpen);
  assert.equal(altRaw, 'not_approved'); // the dismissed A is a hard stop when counted
  assert.equal(altAdjusted, 'conditionally_approved'); // over open-only, no hard stop
  assert.notEqual(
    altRaw,
    altAdjusted,
    'raw is preserved; adjusted is the same rule over a different finding set',
  );
});

test('per-framework: fixing B leaves A and C unchanged (worked example)', () => {
  const matrix: Record<string, CanonicalVerdict> = computeAdjustedVerdictByFramework(
    workedExample,
    getFramework,
    isOpen,
  );
  // A reflects its real, surviving gap; B and C go green once their findings
  // are excluded — computed independently per framework.
  assert.equal(matrix.A, 'not_approved', 'A keeps its real hard-stop gap');
  assert.equal(matrix.B, 'approved', 'B recomputed WITHOUT its dismissed finding');
  assert.equal(matrix.C, 'approved', 'C recomputed WITHOUT its N/A finding');
});

test('each per-framework verdict equals the canonical rule over that framework\'s open set', () => {
  // Independence check: the by-framework helper is nothing more than the one
  // canonical rule applied per group of surviving findings.
  const matrix = computeAdjustedVerdictByFramework(workedExample, getFramework, isOpen);
  for (const fw of ['A', 'B', 'C'] as const) {
    const fwOpen = workedExample.filter((f) => f.framework === fw && f.open);
    assert.equal(
      matrix[fw],
      computeCanonicalVerdict(fwOpen),
      `framework ${fw} must be the canonical rule over its own open findings`,
    );
  }
});

test('a framework whose findings are all excluded still reports approved (empty open set)', () => {
  // B and C have no surviving open findings; they must appear in the matrix as
  // approved (canonical rule over []), not silently drop out.
  const matrix = computeAdjustedVerdictByFramework(workedExample, getFramework, isOpen);
  assert.ok('B' in matrix && 'C' in matrix, 'excluded-only frameworks stay in the matrix');
  assert.equal(matrix.B, 'approved');
  assert.equal(matrix.C, 'approved');
});
