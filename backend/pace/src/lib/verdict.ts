/**
 * The single canonical compliance-verdict rule for PACE.
 *
 * BACKGROUND (the divergence this resolves)
 * -----------------------------------------
 * PACE historically carried TWO different verdict rules:
 *
 *   1. `computeComplianceVerdict` (dynamo-client) — the on-screen / list
 *      verdict, mitigatability-aware: a critical/high gap only fails when
 *      it is a genuine hard stop (`isMitigatable === false`).
 *   2. An inline rule in `renderMarkdown` (validated-service-publisher) —
 *      the PUBLISHED document status, severity-only: ANY critical/high gap
 *      became `not_approved`, ignoring mitigatability.
 *
 * A high-severity but fully mitigatable gap therefore rendered
 * `not_approved` in the published doc while the UI showed
 * conditionally-approved — the display-vs-published divergence.
 *
 * This module is the ONE rule. The on-screen verdict, the published
 * validated-service document, and (in the review layer) the adjusted
 * verdict all derive from `computeCanonicalVerdict` over their respective
 * finding sets. Pure and exported so it is unit-testable without any AWS
 * round-trip.
 *
 * THE LADDER
 * ----------
 *   - no gaps                                  -> approved
 *   - any NON-mitigatable critical/high gap    -> not_approved (hard stop)
 *   - gaps exist, all fixable with config      -> conditionally_approved
 *
 * A critical/high gap that IS mitigatable is not a hard stop —
 * configuration can bring the service into compliance, which is the whole
 * point of the tool. Only `isMitigatable === false` at critical/high fails
 * a service.
 */

/** The canonical verdict vocabulary (matches FrameworkVerdictSchema). */
export type CanonicalVerdict =
  | 'approved'
  | 'conditionally_approved'
  | 'not_approved';

/**
 * The minimal shape a finding needs for the verdict rule. Both PACE gaps
 * (`GapFinding`) and adjudicated review findings satisfy this, so the same
 * rule runs over the raw AI gap set and over the adjusted (surviving
 * `open`) finding set.
 */
export interface VerdictInputFinding {
  severity: 'critical' | 'high' | 'medium' | 'low';
  isMitigatable: boolean;
}

/**
 * Compute the canonical verdict over an arbitrary set of findings.
 *
 * This is the shared primitive. Callers pass whichever finding set is
 * relevant: all gaps (raw AI verdict), one framework's gaps (per-framework
 * verdict), or the surviving `open` findings (adjusted verdict).
 */
export function computeCanonicalVerdict(
  findings: readonly VerdictInputFinding[]
): CanonicalVerdict {
  if (findings.length === 0) {
    return 'approved';
  }
  const hasHardStop = findings.some(
    (f) =>
      (f.severity === 'critical' || f.severity === 'high') &&
      f.isMitigatable === false
  );
  return hasHardStop ? 'not_approved' : 'conditionally_approved';
}

/**
 * The ADJUSTED verdict = the canonical rule applied to the findings that
 * survive review as `open` (Requirement 2.3).
 *
 * This is deliberately NOT a new rule. It is a thin filter in front of
 * `computeCanonicalVerdict`: the caller supplies an `isOpen` predicate that
 * selects the surviving findings, and the SAME canonical rule runs over that
 * smaller set. The raw verdict is `computeCanonicalVerdict` over ALL findings;
 * the adjusted verdict is `computeCanonicalVerdict` over the `open` subset —
 * one rule, two finding sets.
 *
 * Scope note: this helper is intentionally free of the disposition model
 * (task 5) and any per-finding storage (task 6). It knows nothing about
 * `not_applicable` / `risk_accepted` / `dismissed` etc. — those are all just
 * "not open" from here. Task 6 will build the disposition-aware caller on top
 * of this primitive: it derives `isOpen` from a finding's disposition and
 * calls this function, rather than introducing a second rule. Keeping the
 * predicate abstract here avoids locking task 6 into a data model.
 */
export function computeAdjustedVerdict<T extends VerdictInputFinding>(
  findings: readonly T[],
  isOpen: (finding: T) => boolean
): CanonicalVerdict {
  return computeCanonicalVerdict(findings.filter(isOpen));
}

/**
 * The per-framework adjusted matrix (Requirement 8.1): group the surviving
 * `open` findings by framework and apply the canonical rule to each group
 * independently, so different frameworks in one evaluation can reach
 * different adjusted verdicts (Requirement 8.4) and fixing one framework's
 * finding does not touch another's.
 *
 * Like `computeAdjustedVerdict`, this is purely "the same rule over a
 * filtered/grouped set" — it takes abstract `getFramework` and `isOpen`
 * accessors and returns a plain `Record<framework, verdict>`. It introduces
 * no disposition types and no storage; task 6 supplies the accessors from the
 * disposition model it builds. A framework whose findings are all excluded
 * (none left `open`) yields `approved`, matching `computeCanonicalVerdict([])`.
 */
export function computeAdjustedVerdictByFramework<T extends VerdictInputFinding>(
  findings: readonly T[],
  getFramework: (finding: T) => string,
  isOpen: (finding: T) => boolean
): Record<string, CanonicalVerdict> {
  const byFramework = new Map<string, T[]>();
  // Seed every framework that appears in the RAW set so a framework whose
  // findings are all excluded still reports its (now empty -> approved)
  // adjusted verdict, rather than silently vanishing from the matrix.
  for (const finding of findings) {
    const framework = getFramework(finding);
    const group = byFramework.get(framework);
    if (group === undefined) {
      byFramework.set(framework, isOpen(finding) ? [finding] : []);
    } else if (isOpen(finding)) {
      group.push(finding);
    }
  }
  const result: Record<string, CanonicalVerdict> = {};
  for (const [framework, openFindings] of byFramework) {
    result[framework] = computeCanonicalVerdict(openFindings);
  }
  return result;
}
