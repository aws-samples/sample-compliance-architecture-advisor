/**
 * Review-record finding reconstruction
 * (pace-review-and-adjudication — Requirements 7.10, 5.3 / 5.4 / 5.5, 8.3).
 *
 * WHY THIS EXISTS (the publish-trimming regression)
 * -------------------------------------------------
 * On approval, `approval.ts` writes counted findings to `RESULTS.gaps`: open
 * findings and accepted-risk findings. N/A, compensating-control, and dismissed
 * findings remain in the review/audit records and are omitted from RESULTS.
 *
 * But the review-record READ path (`get-evaluation-review`) was sourcing BOTH
 * its `findings[]` list AND its adjusted per-framework matrix from that same
 * trimmed `RESULTS.gaps`. Older published records could therefore expose an
 * open-only set, and current records still omit true exclusions. The review
 * path reconstructs the complete human decision record without changing the
 * counted compliance posture.
 *
 *   - Req 7.10 / 5.3-5.5: a published review record must show findings with
 *     dispositions and justifications, including N/A, compensating-control,
 *     accepted-risk, and dismissed decisions.
 *   - Req 8.3: every framework must remain present in the raw/adjusted matrix,
 *     including a framework whose findings were all truly excluded.
 *
 * WHAT THIS DOES
 * --------------
 * Reconstructs the review record's working finding set as the union of:
 *   (a) counted findings already in `RESULTS.gaps` (open plus accepted risk),
 *       or the full set before publication; and
 *   (b) dispositioned findings recovered from the immutable snapshot when they
 *       are absent from RESULTS. This covers N/A, compensating-control, and
 *       dismissed decisions plus accepted risk in legacy open-only records.
 *
 * `dismissed` findings ARE recovered into the REVIEW RECORD (Req 7.10): the
 * record is the human audit surface and must show every decision a reviewer
 * made, including a rejection ("not a real finding — here is why"). A reviewer
 * who dismissed every finding must still produce a non-empty, auditable record,
 * not a blank page. This is read-path only — a dismissed finding is still
 * removed from the active set, excluded from the verdict, and not published to
 * the KB. Accepted risk differs: it remains counted and published as an unmet
 * requirement. Both stay visible here with their distinct labels and evidence.
 *
 * IDENTITY & IDEMPOTENCE
 * ----------------------
 * Binding is by stable `findingId` (`deriveFindingId` when a finding carries no
 * stamped id), never by array position. Because (b) only appends snapshot
 * findings whose id is NOT already present in (a), the function is a safe no-op
 * for `pending_review` / `in_review` evaluations (there `RESULTS.gaps` still
 * holds everything, so every snapshot finding is already in (a) and nothing is
 * appended — no duplication). Order is stable: (a) first, then the recovered
 * (b) findings in snapshot order.
 *
 * PURITY
 * ------
 * Pure: it takes the three already-loaded inputs and returns the union with no
 * I/O. The read path does the DynamoDB reads and hands the results in, so this
 * is unit-testable offline with no AWS round-trip.
 */

import type { AdjustableFinding } from './adjusted-verdict.js';
import { deriveFindingId } from './finding-id.js';
import type { Disposition } from './analysis-schema.js';

/** A disposition bound to a finding by its stable id (listDispositions shape). */
export interface FindingDispositionRecord {
  findingId: string;
  disposition: Disposition;
}

/**
 * Non-open dispositions that may need snapshot recovery in the review record.
 * Accepted risk is included for compatibility with earlier published records
 * that stored only open findings; current publications already keep it in
 * RESULTS. Recovery never changes verdict math or publication.
 */
const RECOVERED_RECORD_STATES = new Set<Disposition['state']>([
  'not_applicable',
  'risk_accepted',
  'compensating_control',
  'dismissed',
]);

/** The stable id for a finding: the stamped id if present, else derived. */
function idOf(finding: AdjustableFinding): string {
  return finding.findingId ?? deriveFindingId(finding);
}

/**
 * Reconstruct the review record's working findings as the union of the
 * counted results gaps and dispositioned findings recovered from the immutable
 * snapshot. See the module header for the rationale.
 *
 * @param input.resultsGaps  `RESULTS.gaps`, counted after publish and full before.
 * @param input.snapshotGaps the immutable raw AI findings (may be empty).
 * @param input.dispositions the per-finding dispositions (listDispositions).
 * @returns the union, results gaps first then recovered snapshot gaps, deduped
 *          by stable findingId.
 */
export function reconstructReviewFindings(input: {
  resultsGaps: readonly AdjustableFinding[];
  snapshotGaps: readonly AdjustableFinding[];
  dispositions: readonly FindingDispositionRecord[];
}): AdjustableFinding[] {
  const { resultsGaps, snapshotGaps, dispositions } = input;

  // Index dispositions by stable finding id (never by array position).
  const dispositionById = new Map<string, Disposition>();
  for (const { findingId, disposition } of dispositions) {
    dispositionById.set(findingId, disposition);
  }

  // The ids already present in the surviving results gaps — never recover one
  // of these again (keeps the function idempotent / a no-op pre-publish).
  const presentIds = new Set<string>();
  const union: AdjustableFinding[] = [];
  for (const gap of resultsGaps) {
    presentIds.add(idOf(gap));
    union.push(gap);
  }

  // Recover dispositioned snapshot findings not already present. This includes
  // accepted risk only for compatibility with legacy open-only RESULTS.
  for (const snapGap of snapshotGaps) {
    const id = idOf(snapGap);
    if (presentIds.has(id)) continue;
    const disposition = dispositionById.get(id);
    if (disposition === undefined) continue;
    if (!RECOVERED_RECORD_STATES.has(disposition.state)) continue;
    presentIds.add(id);
    union.push(snapGap);
  }

  return union;
}
