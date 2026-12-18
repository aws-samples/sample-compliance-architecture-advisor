import type {
  FrameworkVerdict,
  GapFinding,
  StrengthFinding,
} from '../../../../shared/src/types/evaluation';
import { CheckCircle, AlertTriangle, XCircle } from 'lucide-react';
import {
  Accordion,
  AccordionItem,
  AccordionTrigger,
  AccordionContent,
} from '@/components/ui/accordion';
import { GapList } from './GapList';
import { StrengthList } from './StrengthList';

interface ComplianceMatrixProps {
  verdicts: FrameworkVerdict[];
  gaps: GapFinding[];
  strengths: StrengthFinding[];
}

const VERDICT_CONFIG = {
  approved: {
    icon: CheckCircle,
    color: 'text-emerald-400',
    bg: 'bg-emerald-400/10',
    border: 'border-emerald-400/30',
    label: 'Approved',
    rank: 2,
  },
  conditionally_approved: {
    icon: AlertTriangle,
    color: 'text-amber-400',
    bg: 'bg-amber-400/10',
    border: 'border-amber-400/30',
    label: 'Conditional',
    rank: 1,
  },
  not_approved: {
    icon: XCircle,
    color: 'text-red-400',
    bg: 'bg-red-400/10',
    border: 'border-red-400/30',
    label: 'Not Approved',
    rank: 0,
  },
};

// Split a summary paragraph into individual sentences so each renders on
// its own line. Avoids splitting on abbreviations / decimals (e.g. "1.2",
// "L3.", "v2.0") by only breaking on punctuation followed by a capital or "(".
function splitSentences(text: string): string[] {
  if (!text) return [];
  return text
    .replace(/([.!?])\s+(?=[A-Z(])/g, '$1\n')
    .split('\n')
    .map((s) => s.trim())
    .filter(Boolean);
}

export function ComplianceMatrix({ verdicts, gaps, strengths }: ComplianceMatrixProps) {
  if (!verdicts || verdicts.length === 0) return null;

  // Worst-first: not_approved → conditional → approved, then most gaps first.
  const sorted = [...verdicts].sort((a, b) => {
    const rankDiff = VERDICT_CONFIG[a.verdict].rank - VERDICT_CONFIG[b.verdict].rank;
    if (rankDiff !== 0) return rankDiff;
    return b.gapCount - a.gapCount;
  });

  return (
    <div className="mb-8">
      {/* Each framework is a collapsed row; expanding reveals its findings. */}
      <Accordion type="multiple" className="space-y-2">
        {sorted.map((v) => {
          const config = VERDICT_CONFIG[v.verdict];
          const Icon = config.icon;
          const fwGaps = gaps.filter((g) => g.framework === v.framework);
          const fwStrengths = strengths.filter((s) => s.framework === v.framework);
          const sentences = splitSentences(v.summary);

          return (
            <AccordionItem key={v.framework} value={v.framework} className={config.bg}>
              <AccordionTrigger>
                <div className="flex items-center gap-3 min-w-0 text-left">
                  <Icon className={`h-4 w-4 shrink-0 ${config.color}`} />
                  <span className="font-medium text-white truncate">{v.framework}</span>
                </div>
              </AccordionTrigger>
              <AccordionContent className="pt-4">
                {/* Verdict rationale */}
                {sentences.length > 0 && (
                  <ul className="mb-4 space-y-1">
                    {sentences.map((s, i) => (
                      <li key={i} className="text-sm text-white/70 leading-relaxed">
                        {s}
                      </li>
                    ))}
                  </ul>
                )}

                {/* Findings for this framework — full width, Compliance Gaps
                    first, then Strengths last. The framework chip is dropped
                    since everything here is already scoped to this framework. */}
                {fwGaps.length === 0 && fwStrengths.length === 0 ? (
                  <p className="text-sm text-white/50">
                    No individual findings tagged to this framework.
                  </p>
                ) : (
                  <div className="space-y-6">
                    {fwGaps.length > 0 && <GapList gaps={fwGaps} showFramework={false} />}
                    {fwStrengths.length > 0 && <StrengthList strengths={fwStrengths} />}
                  </div>
                )}
              </AccordionContent>
            </AccordionItem>
          );
        })}
      </Accordion>
    </div>
  );
}
