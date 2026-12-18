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

const UNKNOWN: VerdictStyle = {
  label: 'Unknown',
  chip: 'text-slate-300 bg-slate-400/10 border-slate-400/30',
};

export function verdictStyle(verdict: Verdict | null | undefined): VerdictStyle {
  // Only a recognised verdict value gets a verdict label. A missing or
  // unrecognised value renders a neutral "Unknown" so it can never read as
  // "Approved" (or as a hard fail). Own-property check avoids prototype keys
  // such as "constructor".
  if (typeof verdict === 'string' && Object.prototype.hasOwnProperty.call(STYLES, verdict)) {
    return STYLES[verdict];
  }
  return UNKNOWN;
}
