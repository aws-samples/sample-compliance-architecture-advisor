/**
 * Verdict → colour mapping, consistent with the results styling
 * (ComplianceMatrix's VERDICT_CONFIG): approved=green, conditionally_approved
 * =amber, not_approved=red. Kept pure so it is testable in node.
 */

import type { Verdict } from '../../../shared/src/types/review';

export interface VerdictStyle {
  label: string;
  /** Combined chip classes (text + bg + border). */
  chip: string;
}

const STYLES: Record<Verdict, VerdictStyle> = {
  approved: {
    label: 'Approved',
    chip: 'text-emerald-400 bg-emerald-400/10 border-emerald-400/30',
  },
  conditionally_approved: {
    label: 'Conditional',
    chip: 'text-amber-400 bg-amber-400/10 border-amber-400/30',
  },
  not_approved: {
    label: 'Not Approved',
    chip: 'text-red-400 bg-red-400/10 border-red-400/30',
  },
};

export function verdictStyle(verdict: Verdict): VerdictStyle {
  // An ABSENT/unknown verdict must NOT default to the most alarming label.
  // A missing per-framework key means that framework has no OPEN findings
  // (all excluded or none) — which is `approved` under the canonical rule
  // (empty finding set -> approved). Defaulting to `not_approved` here made a
  // fully-excluded framework render "Not Approved" in the review matrix
  // (Req 8.3). Fall back to `approved` so a missing key can never masquerade
  // as a hard fail.
  return STYLES[verdict] ?? STYLES.approved;
}
