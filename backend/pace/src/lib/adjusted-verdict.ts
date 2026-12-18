/**
 * Per-framework adjusted-verdict computation
 * (pace-review-and-adjudication task 6, Requirements 8.1 / 8.2 / 8.3 / 8.4).
 *
 * WHAT THIS IS
 * ------------
 * The review layer presents TWO per-framework verdict matrices side by side:
 *
 *   - the RAW matrix    — the AI's original posture, computed over the
 *                         immutable snapshot's findings with NO dispositions
 *                         applied (every finding counts); and
 *   - the ADJUSTED matrix — the organization's posture after review, computed
 *                         over the WORKING findings, counting only those a
 *                         reviewer has left `open` (Req 8.1 / 8.2).
 *
 * Both are `Record<framework, CanonicalVerdict>`; `computeReviewMatrices`
 * returns them together so the read path (and task 9's UI) can render
 * raw-vs-adjusted per framework (Req 8.3). Different frameworks in one
 * evaluation can land on different adjusted verdicts (Req 8.4), and fixing one
 * framework's finding never touches another's — each framework's verdict is
 * computed only over its own findings.
 *
 * ONE RULE, TWO FINDING SETS
 * --------------------------
 * There is exactly ONE verdict rule in PACE — `computeCanonicalVerdict` in
 * `verdict.ts` (no gaps → approved; a non-mitigatable critical/high gap →
 * not_approved; else conditionally_approved). This module does NOT introduce a
 * second rule: it is a thin, disposition-aware caller of
 * `computeAdjustedVerdictByFramework`, which is itself `computeCanonicalVerdict`
 * over a grouped/filtered set. The raw matrix runs the rule over ALL findings
 * (`isOpen = () => true`); the adjusted matrix runs the SAME rule over the
 * `open` subset. Adjusted is not a new verdict — it is the canonical rule on a
 * smaller finding set (Req 2.3 / 8.1).
 *
 * RAW IS SNAPSHOT-SOURCED AND IMMUTABLE
 * -------------------------------------
 * `computeRawMatrix` takes the ORIGINAL AI findings (the caller passes the
 * snapshot's `gaps`). It applies no dispositions and reads nothing from the
 * working set, so an edit to a working finding or any disposition CANNOT change
 * the raw matrix — the raw posture stays exactly what the AI first produced
 * (Req 8.2, "preserve the raw matrix alongside"). Keeping raw and adjusted as
 * two separate inputs (snapshot vs working+dispositions) is what makes that
 * guarantee structural rather than a matter of discipline.
 *
 * BINDING IS BY STABLE findingId, NOT ARRAY POSITION
 * --------------------------------------------------
 * A finding's disposition is paired to it by the STABLE finding id
 * (`deriveFindingId`, or a stamped `findingId`), never by index into either
 * array. Dispositions are supplied as `{ findingId, disposition }` records
 * (from `listDispositions`) and looked up in a `Map` keyed by id, so reordering
 * the dispositions, or adding an unrelated one, cannot mis-bind a decision to
 * the wrong finding (Req 3.2).
 *
 * UN-ADJUDICATED FINDING DEFAULTS TO COUNTED (`open`)
 * ---------------------------------------------------
 * A working finding with NO disposition yet is counted. `open` and
 * `risk_accepted` findings both remain in the verdict: risk acceptance records
 * an authorized decision to tolerate an unmet requirement, not compliance.
 * Not-applicable, compensated, and dismissed findings are excluded. A flagged
 * finding stays `open`, so it also still counts.
 *
 * PURITY
 * ------
 * Every function here is pure: it takes the findings and dispositions as
 * arguments and does no I/O. The read path (`get-evaluation-review`) does the
 * DynamoDB reads and hands the results in; these functions just compute, so
 * they are unit-testable offline with no AWS round-trip.
 */

import {
  computeAdjustedVerdictByFramework,
  computeCanonicalVerdict,
  type CanonicalVerdict,
} from './verdict.js';
import { deriveFindingId } from './finding-id.js';
import type { AnalysisOutput, Disposition } from './analysis-schema.js';
import { dispositionCountsTowardVerdict } from './analysis-schema.js';

/** A per-framework verdict ROW — the shape the frontend matrix renders. */
export type FrameworkVerdict = AnalysisOutput['frameworkVerdicts'][number];

/**
 * The minimal shape a finding needs for this layer: the verdict inputs
 * (`severity` + `isMitigatable`), the `framework` it is scoped to, and its
 * identifying tuple (so its stable id can be derived). Both a raw AI
 * `GapFinding` and an adjudicated working finding satisfy this.
 */
export interface AdjustableFinding {
  severity: 'critical' | 'high' | 'medium' | 'low';
  isMitigatable: boolean;
  framework: string;
  policyCitation: string;
  dimension: string;
  /** Optional pre-stamped id; when absent it is derived from the tuple. */
  findingId?: string;
}

/**
 * A disposition bound to a finding by its stable id — exactly the shape
 * `listDispositions` returns. Re-declared here (structurally identical) so the
 * pure compute layer does not depend on the DynamoDB module.
 */
export interface FindingDisposition {
  findingId: string;
  disposition: Disposition;
}

/** The pair of matrices presented together in the review view. */
export interface ReviewMatrices {
  /** RAW per-framework verdict over the ORIGINAL AI findings (snapshot). */
  raw: Record<string, CanonicalVerdict>;
  /** ADJUSTED per-framework verdict over the working `open` findings. */
  adjusted: Record<string, CanonicalVerdict>;
}

/**
 * The stable id for a finding: the pre-stamped `findingId` if present,
 * otherwise derived server-side from the finding's own tuple. Never trusts a
 * position — always resolves to content-derived identity.
 */
function idOf(finding: AdjustableFinding): string {
  return finding.findingId ?? deriveFindingId(finding);
}

/**
 * Compute the RAW per-framework matrix over the ORIGINAL AI findings.
 *
 * Every finding counts (no dispositions applied): this is the AI's posture as
 * generated. Callers pass the immutable snapshot's `gaps`, so the result is
 * unaffected by any later edit or disposition (Req 8.2). Uses the ONE canonical
 * rule via `computeAdjustedVerdictByFramework` with `isOpen = () => true`, so
 * every framework that appears is present in the matrix.
 */
export function computeRawMatrix(
  rawFindings: readonly AdjustableFinding[]
): Record<string, CanonicalVerdict> {
  return computeAdjustedVerdictByFramework(
    rawFindings,
    (f) => f.framework,
    () => true
  );
}

/**
 * Compute the ADJUSTED per-framework matrix over the WORKING findings, counting
 * only those left `open` after review.
 *
 * Each working finding is paired with its disposition BY stable findingId (not
 * position). A finding is `open` — and therefore COUNTS — when it has no
 * disposition yet (un-adjudicated defaults to counted) OR its disposition
 * `state === 'open'` (including a flagged finding, which stays `open`). Any
 * other disposition state (`not_applicable` / `risk_accepted` /
 * `compensating_control` / `dismissed`) is excluded from the verdict. Grouping
 * by framework and applying the canonical rule per group is delegated to
 * `computeAdjustedVerdictByFramework`, so an all-excluded framework still
 * reports `approved` and each framework is computed independently (Req 8.1 /
 * 8.4).
 */
export function computeAdjustedMatrix(
  workingFindings: readonly AdjustableFinding[],
  dispositions: readonly FindingDisposition[]
): Record<string, CanonicalVerdict> {
  // Index dispositions by the STABLE finding id so binding is by identity,
  // never by array position; an unrelated/extra disposition simply never
  // matches a finding and is ignored.
  const byId = new Map<string, Disposition>();
  for (const { findingId, disposition } of dispositions) {
    byId.set(findingId, disposition);
  }

  const isOpen = (finding: AdjustableFinding): boolean => {
    const disposition = byId.get(idOf(finding));
    // Un-adjudicated, open, and accepted-risk findings remain counted.
    // Accepting risk records authority; it does not satisfy the requirement.
    return (
      disposition === undefined ||
      dispositionCountsTowardVerdict(disposition.state)
    );
  };

  return computeAdjustedVerdictByFramework(
    workingFindings,
    (f) => f.framework,
    isOpen
  );
}

/**
 * Compute BOTH matrices for presentation together (Req 8.3): the raw matrix
 * from the immutable snapshot's findings, and the adjusted matrix from the
 * working findings paired with their dispositions.
 *
 * Raw and adjusted are computed from SEPARATE inputs on purpose — raw never
 * reads the working set or the dispositions, so it cannot be perturbed by an
 * edit or a disposition; the two postures are both recoverable and presented
 * side by side.
 */
export function computeReviewMatrices(input: {
  rawFindings: readonly AdjustableFinding[];
  workingFindings: readonly AdjustableFinding[];
  dispositions: readonly FindingDisposition[];
}): ReviewMatrices {
  return {
    raw: computeRawMatrix(input.rawFindings),
    adjusted: computeAdjustedMatrix(input.workingFindings, input.dispositions),
  };
}

/**
 * Recompute the per-framework verdict ROWS (verdict + counts) over the
 * COUNTED findings, for the RESULTS write-back the Results-page Compliance
 * Matrix reads. Counted means `open` or `risk_accepted`.
 *
 * The write-back rows must match the same counted gap set in RESULTS. True
 * exclusions can make a framework approved with zero counts; accepting risk
 * cannot, because the requirement remains unmet.
 *
 * WHAT IT COMPUTES (per framework row)
 * ------------------------------------
 *   - `verdict`         = the ONE canonical rule (`computeCanonicalVerdict`)
 *                         over that framework's counted findings. A framework
 *                         with no counted findings → `approved`.
 *   - `gapCount`        = number of counted findings in that framework.
 *   - `mitigatableCount`= counted findings with `isMitigatable !== false`.
 *   - `hardStopCount`   = counted findings with `isMitigatable === false`.
 *   - `summary`         = carried through UNCHANGED from the original raw row
 *                         (matched by framework name); '' when there is none.
 *                         Only verdict + counts are recomputed — the prose
 *                         summary is left as the AI wrote it.
 *
 * FRAMEWORK SET
 * -------------
 * One row per framework that appears in the RAW `frameworkVerdicts`, so a
 * framework whose findings were ALL excluded still shows a row — now
 * green/`approved` with zero counts — rather than vanishing from the matrix. A
 * framework that appears only in counted findings is also included, with
 * summary ''. Row order follows the raw rows, then extra frameworks.
 *
 * SCOPE
 * -----
 * This feeds ONLY the RESULTS write-back (`saveAdjudicatedResults`). The S3
 * publish document is UNCHANGED — it continues to carry the raw
 * `frameworkVerdicts` and the separate exclusions array. Pure (no I/O), so it
 * is unit-tested directly.
 */
export function buildAdjudicatedFrameworkVerdicts(
  rawFrameworkVerdicts: readonly FrameworkVerdict[],
  countedFindings: readonly AdjustableFinding[]
): FrameworkVerdict[] {
  const countedByFramework = new Map<string, AdjustableFinding[]>();
  for (const finding of countedFindings) {
    const group = countedByFramework.get(finding.framework);
    if (group === undefined) {
      countedByFramework.set(finding.framework, [finding]);
    } else {
      group.push(finding);
    }
  }

  // Original summary text, keyed by framework name, carried through unchanged.
  const summaryByFramework = new Map<string, string>();
  for (const row of rawFrameworkVerdicts) {
    summaryByFramework.set(row.framework, row.summary);
  }

  const rowFor = (framework: string): FrameworkVerdict => {
    const counted = countedByFramework.get(framework) ?? [];
    const hardStopCount = counted.filter((f) => f.isMitigatable === false).length;
    const mitigatableCount = counted.length - hardStopCount;
    return {
      framework,
      verdict: computeCanonicalVerdict(counted),
      gapCount: counted.length,
      mitigatableCount,
      hardStopCount,
      summary: summaryByFramework.get(framework) ?? '',
    };
  };

  const rows: FrameworkVerdict[] = [];
  const emitted = new Set<string>();

  // 1. One row per framework present in the RAW rows (preserves order + keeps
  //    all-excluded frameworks visible as approved/zero-count rows).
  for (const row of rawFrameworkVerdicts) {
    if (emitted.has(row.framework)) continue;
    emitted.add(row.framework);
    rows.push(rowFor(row.framework));
  }

  // 2. Defensive: frameworks found only in counted findings still get a row.
  for (const framework of countedByFramework.keys()) {
    if (emitted.has(framework)) continue;
    emitted.add(framework);
    rows.push(rowFor(framework));
  }

  return rows;
}
