/**
 * Pure review-adjudication logic — no React, no DOM — so it is unit-testable
 * in Vitest's default node environment (this repo carries no jsdom /
 * testing-library; component behaviour is verified through pure helpers, the
 * way the rest of pace-ui's suite is).
 *
 * Holds:
 *  - the UI label / tooltip catalogue (design "UI labels vs. stored codes"),
 *  - the discriminated PATCH-body builder,
 *  - per-framework grouping of findings,
 *  - client-side cross-framework linkage detection (fallback for Req 5.8),
 *  - the client-side approve gate that MIRRORS the server gate (Req 6.1).
 *
 * The stored disposition codes are the stable contract; the labels here are
 * presentation-only and may be renamed without changing a code.
 */

import type {
  DispositionAction,
  DispositionState,
  FindingEdit,
  FindingLinkage,
  ReviewFinding,
  ReviewStatus,
  Verdict,
} from '../../../shared/src/types/review';

/** The reviewer's per-finding verbs. `flag`/`unflag`/`edit` are not dispositions. */
export type ActionKey =
  | 'accept'
  | 'risk_accepted'
  | 'not_applicable'
  | 'compensating_control'
  | 'dismiss'
  | 'flag'
  | 'unflag'
  | 'edit';

export interface ActionSpec {
  /** The plain-language button label the reviewer sees (verbatim from design). */
  label: string;
  /** The tooltip text (verbatim from design). */
  tooltip: string;
  /** The stored disposition code this action writes, if it is a disposition. */
  disposition: DispositionState | null;
  /** Whether the server requires a non-empty justification for this action. */
  requiresJustification: boolean;
}

/**
 * UI labels vs. stored codes — verbatim from design.md.
 * Labels are presentation-only; the disposition codes are the stable contract.
 */
export const ACTION_SPECS: Record<
  Exclude<ActionKey, 'unflag'>,
  ActionSpec
> = {
  accept: {
    label: 'Confirm',
    tooltip:
      'The finding is valid — keep it open and remediate it. Counts toward the framework verdict.',
    disposition: 'open',
    requiresJustification: false,
  },
  risk_accepted: {
    label: 'Accept Risk',
    tooltip:
      'Valid and knowingly left unresolved under an authorized risk decision. It remains in the compliance verdict and requires a justification, authority reference, and expiry.',
    disposition: 'risk_accepted',
    requiresJustification: true,
  },
  not_applicable: {
    label: 'Not Applicable',
    tooltip:
      'Valid in general, but does not apply to this environment. Excluded from the verdict; stays visible with a justification.',
    disposition: 'not_applicable',
    requiresJustification: true,
  },
  compensating_control: {
    label: 'Covered Elsewhere',
    tooltip:
      'Addressed by a compensating control elsewhere. Excluded from the verdict; requires a description of that control.',
    disposition: 'compensating_control',
    requiresJustification: true,
  },
  dismiss: {
    label: 'Reject',
    tooltip:
      'Not a real finding (hallucinated or duplicate). Removed from the set; the AI original is retained in the snapshot.',
    disposition: 'dismissed',
    requiresJustification: true,
  },
  flag: {
    label: 'Flag',
    tooltip:
      'Unsure — mark for follow-up. Does not change the verdict, but blocks approval until resolved.',
    disposition: null,
    requiresJustification: false,
  },
  edit: {
    label: 'Edit',
    tooltip:
      "Correct the finding's wording, severity, framework, citation, or mitigatability. The AI original is snapshotted for diff.",
    disposition: null,
    requiresJustification: false,
  },
};

/** The resolve control shown when a finding is already flagged. */
export const UNFLAG_SPEC = {
  label: 'Resolve flag',
  tooltip: 'Clear the follow-up flag once the question is resolved.',
} as const;

/** Actions that require the reviewer to supply a justification before submit. */
export function actionRequiresJustification(key: ActionKey): boolean {
  if (key === 'unflag' || key === 'flag' || key === 'edit') return false;
  return ACTION_SPECS[key].requiresJustification;
}

/**
 * Build the discriminated PATCH body for a per-finding action. `justification`
 * / `authorityRef` / `expiry` are only attached where the action carries them.
 */
export function buildDispositionBody(
  key: ActionKey,
  opts: {
    justification?: string;
    authorityRef?: string;
    expiry?: string;
    edit?: FindingEdit;
  } = {},
): DispositionAction {
  const justification = opts.justification?.trim() ?? '';
  switch (key) {
    case 'accept':
      return { action: 'accept' };
    case 'unflag':
      return { action: 'unflag' };
    case 'flag':
      return justification
        ? { action: 'flag', justification }
        : { action: 'flag' };
    case 'dismiss':
      return { action: 'dismiss', justification };
    case 'not_applicable':
      return { action: 'not_applicable', justification };
    case 'compensating_control':
      return { action: 'compensating_control', justification };
    case 'risk_accepted': {
      return {
        action: 'risk_accepted',
        justification,
        authorityRef: opts.authorityRef?.trim() ?? '',
        expiry: opts.expiry?.trim() ?? '',
      };
    }
    case 'edit':
      return justification
        ? { action: 'edit', edit: opts.edit ?? {}, justification }
        : { action: 'edit', edit: opts.edit ?? {} };
    default: {
      // Exhaustiveness guard.
      const _never: never = key;
      throw new Error(`Unknown action: ${_never as string}`);
    }
  }
}

/**
 * A justification-requiring submit is disabled until a non-empty justification
 * is entered — mirrors the server so the user is not surprised by a 400.
 */
export function canSubmitAction(
  key: ActionKey,
  justification: string,
  opts: { authorityRef?: string; expiry?: string } = {},
): boolean {
  if (!actionRequiresJustification(key)) return true;
  if (!justification.trim()) return false;
  if (key === 'risk_accepted') {
    const authorityRef = opts.authorityRef?.trim();
    const expiry = opts.expiry?.trim();
    return Boolean(
      authorityRef &&
        expiry &&
        /^\d{4}-\d{2}-\d{2}$/.test(expiry) &&
        Date.parse(expiry) > Date.now(),
    );
  }
  return true;
}

/** All framework keys present in the raw/adjusted matrices, stable-sorted. */
export function frameworksOf(raw: Record<string, Verdict>): string[] {
  return Object.keys(raw).sort((a, b) => a.localeCompare(b));
}

/** Findings scoped to one framework. */
export function findingsForFramework(
  findings: ReviewFinding[],
  framework: string,
): ReviewFinding[] {
  return findings.filter((f) => f.framework === framework);
}

/**
 * Client-side cross-framework linkage detection — the FALLBACK used when the
 * review response does not include a server-provided `linkages` list
 * (framework-linkage detection lives server-side, task 5.5).
 *
 * Groups findings that share the same dimension + policyCitation across more
 * than one framework. Only groups spanning >1 framework are linkages.
 *
 * TODO: prefer a server-provided linkage list once the review endpoint
 * surfaces one; this heuristic is a stand-in for that contract.
 */
export function detectLinkages(findings: ReviewFinding[]): FindingLinkage[] {
  const groups = new Map<string, ReviewFinding[]>();
  for (const f of findings) {
    const key = `${f.dimension}\u0000${f.policyCitation}`;
    const bucket = groups.get(key) ?? [];
    bucket.push(f);
    groups.set(key, bucket);
  }

  const linkages: FindingLinkage[] = [];
  for (const [key, bucket] of groups) {
    const frameworks = new Set(bucket.map((f) => f.framework));
    if (frameworks.size > 1) {
      linkages.push({ key, findingIds: bucket.map((f) => f.findingId) });
    }
  }
  return linkages;
}

/**
 * The findingIds linked to a given finding (across other frameworks),
 * excluding the finding itself. Prefers a server-provided linkage list; falls
 * back to client-side detection.
 */
export function linkedFindingIds(
  findingId: string,
  findings: ReviewFinding[],
  serverLinkages?: FindingLinkage[],
): string[] {
  const linkages = serverLinkages ?? detectLinkages(findings);
  for (const l of linkages) {
    if (l.findingIds.includes(findingId)) {
      return l.findingIds.filter((id) => id !== findingId);
    }
  }
  return [];
}

/**
 * The client-side approve gate — MIRRORS the authoritative server gate
 * (task 7.1 / Req 6.1): approval is blocked while any finding is
 * undispositioned OR any finding is flagged for follow-up. This is UX only;
 * the server remains authoritative.
 */
export interface ApproveGate {
  canApprove: boolean;
  undispositionedCount: number;
  flaggedCount: number;
  reason: string | null;
}

export function computeApproveGate(findings: ReviewFinding[]): ApproveGate {
  const undispositioned = findings.filter((f) => f.disposition === null);
  const flagged = findings.filter((f) => f.disposition?.followUp === true);

  const undispositionedCount = undispositioned.length;
  const flaggedCount = flagged.length;

  let reason: string | null = null;
  if (undispositionedCount > 0 && flaggedCount > 0) {
    reason = `${undispositionedCount} finding(s) not yet reviewed and ${flaggedCount} flagged for follow-up must be resolved before publishing.`;
  } else if (undispositionedCount > 0) {
    reason = `${undispositionedCount} finding(s) not yet reviewed. Every finding needs a disposition before publishing.`;
  } else if (flaggedCount > 0) {
    reason = `${flaggedCount} finding(s) flagged for follow-up. Resolve the flag(s) before publishing.`;
  }

  return {
    canApprove: undispositionedCount === 0 && flaggedCount === 0,
    undispositionedCount,
    flaggedCount,
    reason,
  };
}

/**
 * The full set of findingIds an action should fire against when the reviewer
 * chooses to apply a decision across linked frameworks (Req 5.8): the finding
 * itself first, then each linked finding. Deduped, order-preserving.
 */
export function applyTargets(
  findingId: string,
  linkedIds: string[],
): string[] {
  const seen = new Set<string>();
  const out: string[] = [];
  for (const id of [findingId, ...linkedIds]) {
    if (!seen.has(id)) {
      seen.add(id);
      out.push(id);
    }
  }
  return out;
}

/**
 * True when a review is in a FINALIZED (terminal) state and so must render as a
 * read-only review record rather than an editable adjudication surface:
 * `'published'` (the record published to the KB) or `'rejected'`. The active
 * states — `'pending_review'` / `'in_review'` — remain editable.
 *
 * The server is still authoritative (it rejects mutations on a terminal
 * review); this gate is UX so finalized records are not presented as editable.
 */
export function isReadOnlyReview(reviewStatus: ReviewStatus | undefined): boolean {
  return reviewStatus === 'published' || reviewStatus === 'rejected';
}

/**
 * True when an eval has a finalized review record worth surfacing a "View
 * review record" link for from the results screen. A `'published'` eval has a
 * record published to the KB; this is the main case. The active states
 * (`'pending_review'` / `'in_review'`) and an absent status have no finalized
 * record, so no link. Kept pure so it is unit-testable in the node env.
 */
export function hasReviewRecord(reviewStatus: ReviewStatus | undefined): boolean {
  return reviewStatus === 'published';
}

/** Display helper: the human label for a stored disposition state. */
export function dispositionLabel(state: DispositionState): string {
  switch (state) {
    case 'open':
      return 'Confirmed (open)';
    case 'risk_accepted':
      return 'Risk accepted';
    case 'not_applicable':
      return 'Not applicable';
    case 'compensating_control':
      return 'Covered elsewhere';
    case 'dismissed':
      return 'Rejected';
    default:
      return state;
  }
}
