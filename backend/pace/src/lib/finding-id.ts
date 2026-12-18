/**
 * Stable, deterministic finding identity (pace-review-and-adjudication
 * prerequisite #3, Requirements 3.1 / 3.2).
 *
 * WHY THIS EXISTS
 * ---------------
 * A review decision (disposition) must bind to a *specific finding*, not to
 * an array position, and it must survive a re-evaluation: if PACE re-runs and
 * produces the same finding again, a previously-recorded disposition
 * (e.g. a signed risk acceptance) has to re-attach to it. Array indices give
 * neither property — reorder or add a finding and every downstream reference
 * silently points at the wrong thing. So every finding gets a durable id
 * derived deterministically from its own content.
 *
 * THE ID
 * ------
 *   id = sha256( canonical(framework) || "\n" || canonical(policyCitation)
 *                || "\n" || canonical(dimension) )  as lowercase hex
 *
 * Properties this buys us:
 *   - DETERMINISTIC across calls AND across processes: sha256 of a fixed byte
 *     sequence is stable everywhere, so a re-run that yields the same
 *     (framework, policyCitation, dimension) yields the same id — the hook
 *     re-evaluation (task 12) uses to re-attach dispositions (Req 3.2 / 3.3).
 *   - COLLISION-RESISTANT across different tuples: two findings with any
 *     differing (post-normalization) field get different ids with
 *     overwhelming probability (sha256).
 *
 * CANONICALIZATION (this is what DEFINES identity — kept deliberately narrow)
 * --------------------------------------------------------------------------
 * Before hashing, each field is normalized by `canonicalizeField`:
 *   1. Unicode NFC normalization (so canonically-equivalent glyphs match).
 *   2. Trim leading/trailing whitespace.
 *   3. Collapse every run of internal whitespace to a single ASCII space.
 * That is the WHOLE normalization. In particular we do NOT lowercase: policy
 * citations and control ids are case-meaningful ("AC-2" vs "ac-2", "RDS" vs
 * "rds"), so folding case would merge findings that are genuinely distinct.
 * Trimming + inner-whitespace-collapse only merges findings that differ by
 * incidental whitespace, which is safe and intended.
 *
 * FIELD-BOUNDARY SAFETY
 * ---------------------
 * The three normalized fields are joined with a newline ("\n") delimiter.
 * After normalization a field can no longer CONTAIN a newline (step 3 turned
 * any newline into a space), so the delimiter is unambiguous: ("A","BC","D")
 * serializes to "A\nBC\nD" and ("A","B","CD") to "A\nB\nCD" — different byte
 * sequences, different ids. No escaping or length-prefixing is needed because
 * the delimiter byte cannot appear inside any field.
 *
 * TRUST
 * -----
 * The id is derived SERVER-SIDE from already-validated finding fields. A
 * model-supplied `findingId` is never trusted — ids are computed here from
 * content, which is why the schema field is optional (the AI never sets it)
 * and why stamping happens on our side of the boundary.
 */

import { createHash } from 'node:crypto';

/** The minimal identifying shape a finding needs to derive its id. */
export interface FindingIdentity {
  framework: string;
  policyCitation: string;
  dimension: string;
}

/** The delimiter joining canonicalized fields — cannot survive inside a field. */
const FIELD_DELIMITER = '\n';

/**
 * Canonicalize a single identifying field. See the module header for the
 * exact rules; this is the definition of "the same field" for identity.
 *
 * Note: case is intentionally PRESERVED (citations/control-ids are
 * case-meaningful). Only whitespace and Unicode form are normalized.
 */
export function canonicalizeField(value: string): string {
  return value
    .normalize('NFC')
    .trim()
    .replace(/\s+/g, ' ');
}

/**
 * Derive the stable, deterministic finding id from a finding's identifying
 * tuple (framework + policyCitation + dimension).
 *
 * Deterministic and process-independent: identical (post-normalization)
 * inputs always produce the identical lowercase-hex sha256 digest.
 */
export function deriveFindingId(finding: FindingIdentity): string {
  const canonical = [
    canonicalizeField(finding.framework),
    canonicalizeField(finding.policyCitation),
    canonicalizeField(finding.dimension),
  ].join(FIELD_DELIMITER);
  return createHash('sha256').update(canonical, 'utf8').digest('hex');
}

/**
 * Stamp a single finding with its derived id. Returns a new object with
 * `findingId` set to `deriveFindingId(gap)`; the input is not mutated. Any
 * pre-existing `findingId` is overwritten — the id is always recomputed
 * server-side from content and never taken on trust.
 */
export function withFindingId<T extends FindingIdentity>(
  gap: T
): T & { findingId: string } {
  return { ...gap, findingId: deriveFindingId(gap) };
}

/**
 * Stamp every finding in a list with its derived id. This is the
 * "reference findings by id, not array position" primitive the review layer
 * builds on: once stamped, dispositions (task 5) and re-attach (task 12) bind
 * to `findingId` rather than to an index into this array.
 */
export function attachFindingIds<T extends FindingIdentity>(
  gaps: readonly T[]
): Array<T & { findingId: string }> {
  return gaps.map(withFindingId);
}

/**
 * Index findings by their derived id for id-keyed lookup (the property that
 * lets a disposition find *its* finding without an array scan). Findings need
 * not already carry a `findingId` — the id is (re)derived here so the map key
 * always matches `deriveFindingId`.
 *
 * If two findings share an identity tuple (and therefore an id), the later one
 * wins the map slot; callers that care about duplicates should dedupe upstream.
 */
export function indexFindingsById<T extends FindingIdentity>(
  gaps: readonly T[]
): Map<string, T> {
  const index = new Map<string, T>();
  for (const gap of gaps) {
    index.set(deriveFindingId(gap), gap);
  }
  return index;
}
