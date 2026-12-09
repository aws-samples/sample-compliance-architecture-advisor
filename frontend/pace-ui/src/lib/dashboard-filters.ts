/**
 * Pure predicates for the two dashboard evaluation lists — no React, no DOM —
 * so the list membership logic is unit-testable in Vitest's default node
 * environment (this repo carries no jsdom; component logic is covered through
 * pure helpers, mirroring `lib/evaluation-status-actions.ts` and
 * `lib/publish-progress.ts`).
 *
 * Why this exists: after the assess/remediate+review split a published
 * evaluation carries `reviewStatus === 'published'` while its assessment
 * `status` stays `'pending_review'` (the review layer does NOT flip `status`
 * to `'complete'`). A dashboard that only recognised `status === 'complete'`
 * for "Validated Services" dropped published services entirely — they were in
 * neither list. `isValidatedService` therefore also counts a review-published
 * eval as validated.
 *
 * NOTE (known follow-up, not fixed here): the validated-services card renders
 * the RAW assessment `complianceVerdict`. For a published eval the
 * adjudicated/ADJUSTED verdict may differ, but the list projection does not
 * carry the adjusted verdict yet, so a published eval currently shows its raw
 * verdict. Surfacing the adjusted verdict is a future list-projection
 * enhancement — out of scope for this filter.
 */

/** Minimal shape these predicates read; keep loose to tolerate list projections. */
interface DashboardEvaluation {
  status?: string;
  reviewStatus?: string;
}

/**
 * True when an eval belongs in "Validated Services": either a legacy finished
 * assessment (`status === 'complete'`) OR a review-published eval
 * (`reviewStatus === 'published'`), whose assessment `status` stays
 * `'pending_review'`. The `||` yields one row per eval, so an eval that is both
 * complete AND published appears exactly once — no double-listing.
 */
export function isValidatedService(e: DashboardEvaluation): boolean {
  return e.status === 'complete' || e.reviewStatus === 'published';
}

/**
 * True when an eval is awaiting human adjudication. `'published'` is NOT in
 * this set, so a published eval never appears in both lists.
 */
export function isPendingReview(e: DashboardEvaluation): boolean {
  return e.reviewStatus === 'pending_review' || e.reviewStatus === 'in_review';
}
