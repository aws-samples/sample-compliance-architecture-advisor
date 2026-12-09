import type {
  DispositionAction,
  FindingLinkage,
  ReviewFinding,
  Verdict,
} from '../../../../shared/src/types/review';
import { verdictStyle } from '@/lib/verdict-style';
import { findingsForFramework, linkedFindingIds } from '@/lib/review-actions';
import { Badge } from '@/components/ui/badge';
import {
  Accordion,
  AccordionItem,
  AccordionTrigger,
  AccordionContent,
} from '@/components/ui/accordion';
import { FindingActionControls } from './FindingActionControls';

interface FrameworkReviewSectionProps {
  framework: string;
  raw: Verdict;
  adjusted: Verdict;
  findings: ReviewFinding[];
  /** All findings (used to resolve cross-framework linkages). */
  allFindings: ReviewFinding[];
  serverLinkages?: FindingLinkage[];
  onAction: (findingId: string, body: DispositionAction) => void;
  disabled?: boolean;
}

function VerdictChip({ label, verdict }: { label: string; verdict: Verdict }) {
  const style = verdictStyle(verdict);
  return (
    <span className="inline-flex items-center gap-1.5 text-xs">
      <span className="text-white/50">{label}</span>
      <span
        className={`rounded-full border px-2 py-0.5 text-[11px] font-semibold ${style.chip}`}
      >
        {style.label}
      </span>
    </span>
  );
}

export function FrameworkReviewSection({
  framework,
  raw,
  adjusted,
  findings,
  allFindings,
  serverLinkages,
  onAction,
  disabled,
}: FrameworkReviewSectionProps) {
  const fwFindings = findingsForFramework(findings, framework);

  return (
    <Accordion type="multiple" className="space-y-2">
      <AccordionItem value={framework} className="bg-white/[0.02]">
        <AccordionTrigger>
          <div className="flex flex-1 flex-wrap items-center justify-between gap-3 pr-3 text-left">
            <span className="min-w-0 truncate font-medium text-white">
              {framework}
            </span>
            <div className="flex items-center gap-4">
              {/* Raw verdict badge */}
              <VerdictChip label="Raw" verdict={raw} />
              {/* Live adjusted verdict badge — refetched after each disposition */}
              <VerdictChip label="Adjusted" verdict={adjusted} />
            </div>
          </div>
        </AccordionTrigger>
        <AccordionContent className="pt-4">
          {fwFindings.length === 0 ? (
            <p className="text-sm text-white/50">
              No findings tagged to this framework.
            </p>
          ) : (
            <div className="space-y-3">
              {fwFindings.map((finding) => {
                const linkedIds = linkedFindingIds(
                  finding.findingId,
                  allFindings,
                  serverLinkages,
                );
                const linkedFrameworks = Array.from(
                  new Set(
                    allFindings
                      .filter((f) => linkedIds.includes(f.findingId))
                      .map((f) => f.framework),
                  ),
                );
                return (
                  <div
                    key={finding.findingId}
                    className="rounded-lg border border-white/10 bg-white/5 p-4"
                  >
                    <div className="mb-2 flex items-start justify-between gap-3">
                      <div className="min-w-0">
                        <p className="text-sm font-semibold leading-snug text-white">
                          {finding.dimension}
                        </p>
                        <p className="mt-0.5 font-mono text-xs text-white/50">
                          {finding.policyCitation}
                        </p>
                      </div>
                      <div className="flex shrink-0 items-center gap-1.5">
                        <Badge
                          variant={
                            finding.severity === 'critical' ||
                            finding.severity === 'high'
                              ? 'fail'
                              : finding.severity === 'medium'
                              ? 'partial'
                              : 'default'
                          }
                        >
                          {finding.severity.toUpperCase()}
                        </Badge>
                        {finding.isMitigatable === false && (
                          <span className="rounded border border-red-400/30 bg-red-400/10 px-1.5 py-0.5 text-xs font-semibold text-red-400">
                            HARD STOP
                          </span>
                        )}
                      </div>
                    </div>

                    <p className="mb-1 text-sm leading-relaxed text-white">
                      {finding.finding}
                    </p>

                    {finding.isMitigatable === false &&
                      finding.hardStopReason && (
                        <p className="mb-1 rounded border border-red-400/10 bg-red-400/5 p-2 text-xs text-red-300/80">
                          {finding.hardStopReason}
                        </p>
                      )}

                    <FindingActionControls
                      finding={finding}
                      linkedIds={linkedIds}
                      linkedFrameworks={linkedFrameworks}
                      onAction={onAction}
                      disabled={disabled}
                    />
                  </div>
                );
              })}
            </div>
          )}
        </AccordionContent>
      </AccordionItem>
    </Accordion>
  );
}
