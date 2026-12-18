import type { AnalysisResult } from '../../../../shared/src/types/evaluation';
import { calculateOverallStatus, groupByDomain } from '@/lib/compliance-status';
import { AlertCircle, CheckCircle, XCircle, Shield } from 'lucide-react';

interface ExecutiveSummaryProps {
  serviceName: string;
  createdAt: string;
  analysisResult: AnalysisResult;
}

export function ExecutiveSummary({
  serviceName,
  createdAt,
  analysisResult,
}: ExecutiveSummaryProps) {
  const domains = groupByDomain(analysisResult);
  const overallStatus = calculateOverallStatus(domains);

  const statusConfig = {
    PASS: {
      icon: CheckCircle,
      color: 'text-green-400',
      bgColor: 'bg-green-500/10',
      borderColor: 'border-green-500/30',
      label: 'Compliant',
    },
    PARTIAL: {
      icon: AlertCircle,
      color: 'text-yellow-400',
      bgColor: 'bg-yellow-500/10',
      borderColor: 'border-yellow-500/30',
      label: 'Gaps Found',
    },
    FAIL: {
      icon: XCircle,
      color: 'text-red-400',
      bgColor: 'bg-red-500/10',
      borderColor: 'border-red-500/30',
      label: 'Action Required',
    },
  };

  const config = statusConfig[overallStatus];

  const formattedDate = new Date(createdAt).toLocaleDateString('en-US', {
    year: 'numeric',
    month: 'long',
    day: 'numeric',
  });

  const criticalCount = analysisResult.gaps.filter(g => g.severity === 'critical').length;
  const highCount = analysisResult.gaps.filter(g => g.severity === 'high').length;

  return (
    <div className={`border rounded-xl px-5 py-3 ${config.bgColor} ${config.borderColor}`}>
      <div className="flex items-center justify-between gap-4 flex-wrap">
        {/* Identity */}
        <div className="flex items-center gap-3 min-w-0">
          <Shield className="h-5 w-5 text-white/60 shrink-0" />
          <div className="min-w-0">
            <h1 className="text-xl font-bold text-white leading-tight truncate">AWS {serviceName}</h1>
            <p className="text-xs text-white/60">Compliance Report &middot; {formattedDate}</p>
          </div>
        </div>

        {/* Metrics — inline row */}
        <div className="flex items-center gap-5 text-center">
          <div>
            <span className="text-xl font-bold text-red-400">{analysisResult.gaps.length}</span>
            <span className="text-xs text-white/60 ml-1.5">Gaps</span>
            {(criticalCount > 0 || highCount > 0) && (
              <span className="text-xs text-red-400/80 ml-1">
                ({criticalCount > 0 && `${criticalCount} crit`}
                {criticalCount > 0 && highCount > 0 && ', '}
                {highCount > 0 && `${highCount} high`})
              </span>
            )}
          </div>
          <div className="h-6 w-px bg-white/10" />
          <div>
            <span className="text-xl font-bold text-amber-300">
              {domains.filter(d => d.status === 'PASS').length}/{domains.length}
            </span>
            <span className="text-xs text-white/60 ml-1.5">Domains Passing</span>
          </div>
        </div>
      </div>
    </div>
  );
}
