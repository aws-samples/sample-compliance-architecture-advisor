/**
 * Review & adjudication types (pace-review-and-adjudication spec, task 9).
 *
 * These mirror the backend review surface:
 *   GET   /api/pace/evaluations/{id}/review
 *   PATCH /api/pace/evaluations/{id}/findings/{findingId}
 *   POST  /api/pace/evaluations/{id}/{approve|send-back|override|note}
 *   GET   /api/pace/evaluations/{id}/audit-trail
 *
 * Stored disposition codes are the stable contract; the UI button labels
 * (Confirm / Accept Risk / Not Applicable / Covered Elsewhere / Reject / Flag /
 * Edit) are presentation-only and mapped in pace-ui/src/lib/review-actions.ts.
 */

import type { GapFinding } from './evaluation.js';

/** Canonical per-framework verdict (Requirement 2.1). */
export type Verdict = 'approved' | 'conditionally_approved' | 'not_approved';

/** Stored disposition codes (design "UI labels vs. stored codes"). */
export type DispositionState =
  | 'open'
  | 'not_applicable'
  | 'risk_accepted'
  | 'compensating_control'
  | 'dismissed';

/** The reviewer's current review lifecycle state for an evaluation. */
export type ReviewStatus =
  | 'pending_review'
  | 'in_review'
  | 'rejected'
  | 'published';

/**
 * A finding's disposition record. `null` on the review response means the
 * finding has not been dispositioned yet ("not yet reviewed").
 */
export interface Disposition {
  state: DispositionState;
  justification?: string;
  authorityRef?: string;
  expiry?: string;
  decidedBy: string;
  decidedAt: string;
  followUp: boolean;
  editedFromOriginal: boolean;
}

/** A finding as returned by the review endpoint (finding + its disposition). */
export interface ReviewFinding extends GapFinding {
  findingId: string;
  framework: string;
  disposition: Disposition | null;
}

/**
 * GET /api/pace/evaluations/{id}/review — findings-with-dispositions plus the
 * raw and adjusted per-framework verdict matrices.
 */
export interface ReviewResponse {
  evaluationId: string;
  reviewStatus: ReviewStatus;
  serviceName: string;
  raw: Record<string, Verdict>;
  adjusted: Record<string, Verdict>;
  findings: ReviewFinding[];
  /**
   * Optional server-provided cross-framework linkages (framework-linkage
   * detection, task 5.5). When absent, the UI falls back to client-side
   * shared-finding grouping (dimension + policyCitation across frameworks).
   * TODO: consume this once the review endpoint surfaces it.
   */
  linkages?: FindingLinkage[];
}

/** A group of findingIds that represent the same finding across frameworks. */
export interface FindingLinkage {
  /** Stable key for the shared finding (e.g. dimension + policyCitation). */
  key: string;
  findingIds: string[];
}

/** Fields editable via the `edit` action (Requirement 5.2). */
export interface FindingEdit {
  finding?: string;
  severity?: GapFinding['severity'];
  framework?: string;
  policyCitation?: string;
  isMitigatable?: boolean;
}

/**
 * The discriminated PATCH body for a per-finding disposition action.
 * Discriminates on `action`.
 */
export type DispositionAction =
  | { action: 'accept' }
  | { action: 'dismiss'; justification: string }
  | { action: 'edit'; edit: FindingEdit; justification?: string }
  | { action: 'not_applicable'; justification: string }
  | {
      action: 'risk_accepted';
      justification: string;
      authorityRef: string;
      expiry: string;
    }
  | { action: 'compensating_control'; justification: string }
  | { action: 'flag'; justification?: string }
  | { action: 'unflag' };

export interface ApproveResponse {
  evaluationId: string;
  reviewStatus: 'published';
  approver: string;
  adjusted: Record<string, Verdict>;
}
