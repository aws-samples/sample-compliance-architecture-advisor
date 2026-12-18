/**
 * Multi-framework linkage DETECTION for the review layer
 * (pace-review-and-adjudication task 5.5, Requirement 5.8).
 *
 * WHY THIS EXISTS
 * ---------------
 * One underlying requirement often lands in more than one compliance
 * framework. In PACE's data model each gap is scoped to a SINGLE framework
 * (see `GapFindingSchema`), so "the same finding under two frameworks" shows
 * up as TWO gaps that share a dimension + policy citation (or that a
 * `frameworkOverlap` entry names together) but differ by `framework` — and
 * therefore derive DIFFERENT finding ids (`finding-id.ts`). If a reviewer
 * dismisses one but forgets the sibling, the adjudicated posture becomes
 * internally inconsistent (dismissed under NIST, still open under CMMC for the
 * identical control).
 *
 * Requirement 5.8: when a finding implicates more than one framework
 * (including a `frameworkOverlap` control) the system must make that
 * relationship VISIBLE and PROMPT the reviewer to apply a decision
 * CONSISTENTLY across the frameworks it affects. The word is "prompt", not
 * "force": this module DETECTS the linkage and exposes a query the review
 * UI (task 9) uses to surface an "apply to the linked findings too?" prompt.
 * It does NOT auto-apply anything, and it never mutates a finding's identity.
 *
 * WHAT THIS MODULE IS (and is NOT)
 * --------------------------------
 * IS: a pure, offline, unit-tested detection/grouping layer over an
 *     `AnalysisOutput` (its `gaps[]` + `frameworkOverlap[]`). Two public
 *     queries — `detectFrameworkLinkages` (all linked groups) and
 *     `linkedFindingIds` (the sibling ids for one finding).
 * IS NOT: the review UI (task 9 renders the prompt), the adjusted verdict
 *     (task 6), evaluation-level actions (task 7), the audit log (task 8), or
 *     the reviewer role (task 11). It also does NOT apply a decision across
 *     frameworks: application stays a UI affordance that calls the existing
 *     per-finding verbs (`adjudication.ts`) once per linked findingId. No
 *     fan-out helper is added here — see the "NO FAN-OUT HELPER" note below.
 *
 * THE TWO MATCHING KEYS (deliberately CONSERVATIVE — documented precisely so
 * they are tunable)
 * ------------------------------------------------------------------------
 * A false "these are linked" prompt is merely annoying (the reviewer declines
 * it); silently MERGING or MIS-linking findings would corrupt the record. So
 * both keys err toward under-linking, and both reuse the SAME field
 * canonicalization as finding identity (`canonicalizeField`: NFC + trim +
 * inner-whitespace-collapse, and crucially NO lowercasing — citations and
 * control ids are case-meaningful, consistent with task 3).
 *
 *   1. SHARED-FINDING key = canonical(dimension) ⲛ canonical(policyCitation).
 *      Gaps that produce the SAME (dimension, policyCitation) pair but sit
 *      under two-or-more DISTINCT frameworks are "the same finding across
 *      frameworks". Requiring BOTH fields to match (not dimension alone) is
 *      the conservative choice: two frameworks each having an "Access Control"
 *      dimension is common and does NOT imply the same control, but the same
 *      dimension AND the same cited control across frameworks is a strong
 *      same-requirement signal. A group is emitted only when the pair spans
 *      ≥2 frameworks; a pair confined to one framework is not a linkage.
 *
 *   2. FRAMEWORK-OVERLAP: each `frameworkOverlap` entry is the AI's OWN signal
 *      that one `requirement` spans a named list of `frameworks` (min 2). For
 *      each entry we link the gaps that (a) sit under a framework named in
 *      that entry's `frameworks` list AND (b) plausibly correspond to the
 *      overlap requirement. "Plausibly corresponds" is defined CONSERVATIVELY
 *      as: the gap's canonical `dimension` OR its canonical `policyCitation`
 *      is EQUAL to the entry's canonical `requirement`. Exact normalized
 *      equality (not substring/fuzzy) keeps a vaguely-worded overlap
 *      `requirement` from sweeping in unrelated gaps. A group is emitted only
 *      when ≥2 gaps (across ≥2 of the named frameworks) match; an overlap that
 *      matches nothing, or only one framework's gap, yields no linkage.
 *
 * Both keys can be widened later (e.g. substring matching for the overlap
 * requirement) without touching callers — the linkage SHAPE is the contract.
 *
 * NO FAN-OUT HELPER (a deliberate scope decision)
 * -----------------------------------------------
 * The task allowed an OPTIONAL thin convenience helper in `adjudication.ts`
 * that applies one verb across an explicit list of findingIds. We do NOT add
 * it: "apply to all linked" is a UI affordance owned by task 9, which already
 * calls the per-finding verbs, and adding a batch entry point now risks
 * pre-empting that UX (how failures are surfaced, whether it is opt-in per
 * sibling, etc.). This module ships DETECTION + the linkage query only; the
 * UI loops the existing verbs itself, once per `linkedFindingIds` result,
 * preserving each verb's per-finding validation.
 */

import type { AnalysisOutput } from './analysis-schema.js';
import { canonicalizeField, deriveFindingId } from './finding-id.js';

/** How a linkage was detected. See the module header for each key's rule. */
export type FrameworkLinkageSource = 'shared-finding' | 'framework-overlap';

/**
 * A group of findings that SHOULD be adjudicated consistently because they
 * implicate the same requirement across multiple frameworks.
 *
 * Fields:
 *   - `source`     — which detection rule produced this group.
 *   - `key`        — a stable, human-readable label for the group. For a
 *                    `shared-finding` group it is `"{dimension} | {citation}"`
 *                    (the canonical pair); for a `framework-overlap` group it
 *                    is the overlap entry's canonical `requirement`. Used by
 *                    the UI to explain WHY the findings are linked.
 *   - `frameworks` — the DISTINCT frameworks the group touches (≥2), in first-
 *                    seen order.
 *   - `findingIds` — the derived ids of the linked findings (≥2), de-duplicated,
 *                    in first-seen order. These are exactly the ids a reviewer
 *                    would apply a consistent decision across.
 */
export interface FrameworkLinkage {
  source: FrameworkLinkageSource;
  key: string;
  frameworks: string[];
  findingIds: string[];
}

/** A gap as it lives in the results (carries its own single framework). */
type Gap = AnalysisOutput['gaps'][number];

/** The canonical (dimension, citation) pair used as the shared-finding key. */
function sharedFindingKey(gap: Gap): string {
  return `${canonicalizeField(gap.dimension)}\n${canonicalizeField(
    gap.policyCitation
  )}`;
}

/** A readable label for a shared-finding group (dimension | citation). */
function sharedFindingLabel(gap: Gap): string {
  return `${canonicalizeField(gap.dimension)} | ${canonicalizeField(
    gap.policyCitation
  )}`;
}

/**
 * Does this gap plausibly correspond to a `frameworkOverlap` requirement?
 *
 * Conservative rule (see module header): the gap's canonical `dimension` OR
 * its canonical `policyCitation` equals the canonical overlap `requirement`.
 * Exact normalized equality only — no substring/fuzzy matching — so a vague
 * requirement string cannot sweep in unrelated gaps.
 */
function gapMatchesOverlapRequirement(
  gap: Gap,
  canonicalRequirement: string
): boolean {
  return (
    canonicalizeField(gap.dimension) === canonicalRequirement ||
    canonicalizeField(gap.policyCitation) === canonicalRequirement
  );
}

/**
 * Push a distinct value onto an accumulator array (preserving first-seen order).
 */
function pushDistinct(acc: string[], value: string): void {
  if (!acc.includes(value)) acc.push(value);
}

/**
 * Detect all multi-framework linkages in an evaluation's results.
 *
 * Returns every group of findings that should be adjudicated consistently,
 * from BOTH detection rules:
 *   - `shared-finding` groups: gaps sharing the canonical (dimension,
 *     policyCitation) pair across ≥2 distinct frameworks.
 *   - `framework-overlap` groups: for each `frameworkOverlap` entry, the gaps
 *     under a named framework whose dimension/citation matches the overlap
 *     requirement (≥2 gaps across ≥2 named frameworks).
 *
 * A group is only emitted when it genuinely spans multiple frameworks and
 * multiple findings; a single-framework finding with no overlap yields nothing.
 * The same finding id may legitimately appear in more than one group (e.g. a
 * gap that both shares a control with a sibling AND is named by an overlap
 * entry) — the two groups explain two different relationships.
 *
 * Pure: no I/O, no mutation of the input. Ids are derived on the fly via
 * `deriveFindingId`, so callers need not have stamped `findingId` first.
 */
export function detectFrameworkLinkages(
  results: Pick<AnalysisOutput, 'gaps' | 'frameworkOverlap'>
): FrameworkLinkage[] {
  const linkages: FrameworkLinkage[] = [];
  const gaps = results.gaps ?? [];

  // --- Rule 1: shared-finding (same dimension+citation, differing framework) ---
  // Group gaps by their canonical (dimension, citation) key, tracking the
  // distinct frameworks and the finding ids seen for that key.
  const byPair = new Map<
    string,
    { label: string; frameworks: string[]; findingIds: string[] }
  >();
  for (const gap of gaps) {
    const key = sharedFindingKey(gap);
    let entry = byPair.get(key);
    if (entry === undefined) {
      entry = { label: sharedFindingLabel(gap), frameworks: [], findingIds: [] };
      byPair.set(key, entry);
    }
    pushDistinct(entry.frameworks, gap.framework);
    pushDistinct(entry.findingIds, deriveFindingId(gap));
  }
  for (const entry of byPair.values()) {
    // Emit only when the same control spans ≥2 distinct frameworks (and thus
    // ≥2 distinct finding ids).
    if (entry.frameworks.length >= 2 && entry.findingIds.length >= 2) {
      linkages.push({
        source: 'shared-finding',
        key: entry.label,
        frameworks: entry.frameworks,
        findingIds: entry.findingIds,
      });
    }
  }

  // --- Rule 2: framework-overlap (the AI's own multi-framework signal) ------
  for (const overlap of results.frameworkOverlap ?? []) {
    const canonicalRequirement = canonicalizeField(overlap.requirement);
    const namedFrameworks = new Set(
      overlap.frameworks.map((f) => canonicalizeField(f))
    );
    const frameworks: string[] = [];
    const findingIds: string[] = [];
    for (const gap of gaps) {
      // (a) the gap must sit under a framework this overlap names, and
      // (b) it must plausibly correspond to the overlap requirement.
      if (!namedFrameworks.has(canonicalizeField(gap.framework))) continue;
      if (!gapMatchesOverlapRequirement(gap, canonicalRequirement)) continue;
      pushDistinct(frameworks, gap.framework);
      pushDistinct(findingIds, deriveFindingId(gap));
    }
    // Emit only when the overlap actually links ≥2 findings across ≥2 of the
    // frameworks it names — otherwise there is nothing to apply "consistently".
    if (frameworks.length >= 2 && findingIds.length >= 2) {
      linkages.push({
        source: 'framework-overlap',
        key: canonicalizeField(overlap.requirement),
        frameworks,
        findingIds,
      });
    }
  }

  return linkages;
}

/**
 * Given the finding a reviewer is acting on, return the OTHER finding ids that
 * should receive a consistent decision (Req 5.8).
 *
 * This is the hook the review UI uses to prompt "apply this to the N linked
 * findings too?" and that a future batch action could consume. It is the
 * union of the siblings across EVERY linkage group `findingId` belongs to
 * (a finding can be linked by a shared control AND by an overlap entry), with
 * the input `findingId` itself removed and duplicates collapsed.
 *
 * Returns `[]` when the finding is not linked to anything, and `[]` for an
 * unknown id (an id not present in these results) — an unknown id simply has
 * no siblings. Pure; order is first-seen across the matching groups.
 */
export function linkedFindingIds(
  results: Pick<AnalysisOutput, 'gaps' | 'frameworkOverlap'>,
  findingId: string
): string[] {
  const siblings: string[] = [];
  for (const linkage of detectFrameworkLinkages(results)) {
    if (!linkage.findingIds.includes(findingId)) continue;
    for (const id of linkage.findingIds) {
      if (id !== findingId) pushDistinct(siblings, id);
    }
  }
  return siblings;
}
