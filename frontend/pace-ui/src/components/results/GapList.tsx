import type { GapFinding } from '../../../../shared/src/types/evaluation';
import { Badge } from '@/components/ui/badge';
import { AlertTriangle, Wrench, Copy, Check, ChevronRight } from 'lucide-react';
import { useState } from 'react';

interface GapListProps {
  gaps: GapFinding[];
  // When gaps are already grouped under their framework (e.g. inside a
  // framework accordion row), the per-gap framework chip is redundant.
  showFramework?: boolean;
}

function CopyButton({ text }: { text: string }) {
  const [copied, setCopied] = useState(false);
  const handleCopy = () => {
    navigator.clipboard.writeText(text);
    setCopied(true);
    setTimeout(() => setCopied(false), 2000);
  };
  return (
    <button
      onClick={handleCopy}
      className="absolute top-2 right-2 p-1 rounded bg-white/10 hover:bg-white/20 transition-colors"
      title="Copy to clipboard"
    >
      {copied ? (
        <Check className="h-3.5 w-3.5 text-green-400" />
      ) : (
        <Copy className="h-3.5 w-3.5 text-white/50" />
      )}
    </button>
  );
}

function RemediationBlock({
  remediation,
}: {
  remediation: NonNullable<GapFinding['remediation']>;
}) {
  const [open, setOpen] = useState(false);

  return (
    <div className="mt-3 border-t border-white/10 pt-3">
      {/* "Remediation" itself is the collapse toggle. */}
      <button
        onClick={() => setOpen((v) => !v)}
        className="inline-flex items-center gap-1.5 text-xs font-medium text-slate-400 hover:text-slate-300 transition-colors"
      >
        <ChevronRight className={`h-3.5 w-3.5 transition-transform ${open ? 'rotate-90' : ''}`} />
        <Wrench className="h-3.5 w-3.5" />
        Remediation
      </button>

      {open && (
        <div className="mt-2">
          <p className="text-xs text-amber-300 mb-1">AI-generated, not reviewed. Review before use.</p>
          <p className="text-sm text-white/80 mb-2">{remediation.summary}</p>
          {remediation.code && (
            <div className="relative">
              <pre className="text-xs bg-black/30 border border-white/10 rounded-md p-3 overflow-x-auto text-white/90 font-mono whitespace-pre-wrap">
                {remediation.code}
              </pre>
              <CopyButton text={remediation.code} />
            </div>
          )}
        </div>
      )}
    </div>
  );
}

export function GapList({ gaps, showFramework = true }: GapListProps) {
  if (gaps.length === 0) return null;

  const sorted = [...gaps].sort((a, b) => {
    const order = { critical: 0, high: 1, medium: 2, low: 3 };
    return order[a.severity] - order[b.severity];
  });

  return (
    <div>
      <h4 className="flex items-center gap-2 font-semibold text-red-400 mb-3">
        <AlertTriangle className="h-4 w-4" />
        Compliance Gaps ({gaps.length})
      </h4>
      <div className="space-y-3">
        {sorted.map((gap, idx) => (
          <div
            key={idx}
            className="rounded-lg border border-white/10 bg-white/5 p-4"
          >
            {/* Title (left) with severity + remediability stacked at far right.
                Hovering the title reveals the policy citation in a tooltip. */}
            <div className="flex items-start justify-between gap-3 mb-2">
              <div className="group relative">
                <p className="text-sm font-semibold text-white leading-snug cursor-help decoration-dotted underline-offset-4 group-hover:underline">
                  {gap.dimension}
                </p>
                <span
                  role="tooltip"
                  className="pointer-events-none absolute left-0 top-full z-20 mt-1 w-max max-w-md rounded-md border border-white/15 bg-[hsl(218_67%_14%)] px-2.5 py-1.5 text-xs text-white/80 opacity-0 shadow-lg transition-opacity duration-150 group-hover:opacity-100"
                >
                  <span className="font-mono">{gap.policyCitation}</span>
                  {showFramework && gap.framework && (
                    <span className="ml-2 text-white/50">· {gap.framework}</span>
                  )}
                </span>
              </div>
              <div className="flex items-center gap-1.5 shrink-0">
                <Badge
                  variant={
                    gap.severity === 'critical' || gap.severity === 'high'
                      ? 'fail'
                      : gap.severity === 'medium'
                      ? 'partial'
                      : 'default'
                  }
                >
                  {gap.severity.toUpperCase()}
                </Badge>
                {gap.isMitigatable === false && (
                  <span className="px-1.5 py-0.5 rounded text-xs bg-red-400/10 border border-red-400/30 text-red-400 font-semibold">
                    HARD STOP
                  </span>
                )}
                {gap.isMitigatable === true && (
                  <span className="px-1.5 py-0.5 rounded text-xs bg-amber-400/10 border border-amber-400/30 text-amber-400">
                    Mitigatable
                  </span>
                )}
              </div>
            </div>

            {/* Finding detail */}
            <p className="text-sm text-white leading-relaxed mb-2">{gap.finding}</p>

            {/* Hard stop reason */}
            {!gap.isMitigatable && gap.hardStopReason && (
              <p className="text-xs text-red-300/80 bg-red-400/5 border border-red-400/10 rounded p-2 mb-2">
                {gap.hardStopReason}
              </p>
            )}

            {/* Remediation block (only for mitigatable gaps).
                Summary stays visible; the code is collapsed behind a toggle
                so a domain of findings scans without walls of YAML/JSON. */}
            {gap.remediation && (
              <RemediationBlock remediation={gap.remediation} />
            )}
          </div>
        ))}
      </div>
    </div>
  );
}
