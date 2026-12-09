import type { CostOptimization, ROIAnalysis, FrameworkOverlap } from '../../../../shared/src/types/evaluation';
import { Card, CardContent, CardHeader, CardTitle } from '@/components/ui/card';
import { Badge } from '@/components/ui/badge';
import { DollarSign, TrendingUp, Layers } from 'lucide-react';

export function ROISection({ roiAnalysis }: { roiAnalysis: ROIAnalysis | null | undefined }) {
  if (!roiAnalysis) {
    return <p className="text-sm text-white/60">No ROI analysis available.</p>;
  }
  return (
    <Card className="bg-white/5 border-white/10">
      <CardHeader className="pb-4">
        <CardTitle className="flex items-center gap-2 text-lg font-semibold text-white">
          <TrendingUp className="h-5 w-5 text-amber-300" />
          ROI Analysis
        </CardTitle>
      </CardHeader>
      <CardContent>
        <div className="grid grid-cols-2 md:grid-cols-4 gap-4">
          <div className="rounded-lg bg-white/10/60 p-3 text-center">
            <div className="text-xs text-white/60 mb-1">Remediation Cost</div>
            <div className="text-sm font-semibold text-white">{roiAnalysis.remediationCost}</div>
          </div>
          <div className="rounded-lg bg-white/10/60 p-3 text-center">
            <div className="text-xs text-white/60 mb-1">Risk Reduction</div>
            <div className="text-sm font-semibold text-green-400">{roiAnalysis.riskReduction}</div>
          </div>
          <div className="rounded-lg bg-white/10/60 p-3 text-center">
            <div className="text-xs text-white/60 mb-1">Productivity Gains</div>
            <div className="text-sm font-semibold text-white">{roiAnalysis.productivityGains}</div>
          </div>
          <div className="rounded-lg bg-white/10/60 p-3 text-center">
            <div className="text-xs text-white/60 mb-1">Time to Value</div>
            <div className="text-sm font-semibold text-amber-300">{roiAnalysis.timeToValue}</div>
          </div>
        </div>
      </CardContent>
    </Card>
  );
}

export function CostOptimizationsCard({
  costOptimizations,
}: {
  costOptimizations: CostOptimization[] | null | undefined;
}) {
  const optimizations = Array.isArray(costOptimizations) ? costOptimizations : [];
  if (optimizations.length === 0) {
    return <p className="text-sm text-white/60">No cost optimizations identified.</p>;
  }
  // Highest impact first — sort by implementation complexity high → low.
  const complexityRank = { high: 0, medium: 1, low: 2 };
  const sorted = [...optimizations].sort(
    (a, b) => complexityRank[a.implementationComplexity] - complexityRank[b.implementationComplexity],
  );
  return (
    <Card className="bg-white/5 border-white/10">
      <CardHeader className="pb-4">
        <CardTitle className="flex items-center gap-2 text-lg font-semibold text-white">
          <DollarSign className="h-5 w-5 text-emerald-400" />
          Cost Optimizations
        </CardTitle>
      </CardHeader>
      <CardContent>
        <div className="space-y-3">
          {sorted.map((opt, idx) => (
            <div key={idx} className="rounded-lg border border-white/15/50 bg-white/10/40 p-4">
              <div className="flex items-center gap-2 mb-2">
                <Badge variant={opt.implementationComplexity === 'low' ? 'pass' : opt.implementationComplexity === 'medium' ? 'partial' : 'default'}>
                  {opt.implementationComplexity.toUpperCase()}
                </Badge>
                <span className="text-xs text-white/60">Estimated savings: {opt.estimatedSavings}</span>
              </div>
              <p className="text-sm text-white leading-relaxed">{opt.recommendation}</p>
            </div>
          ))}
        </div>
      </CardContent>
    </Card>
  );
}

export function FrameworkOverlapCard({
  frameworkOverlap,
}: {
  frameworkOverlap: FrameworkOverlap[] | null | undefined;
}) {
  const overlaps = Array.isArray(frameworkOverlap) ? frameworkOverlap : [];
  if (overlaps.length === 0) {
    return <p className="text-sm text-white/60">No framework overlap identified.</p>;
  }
  return (
    <Card className="bg-white/5 border-white/10">
      <CardHeader className="pb-4">
        <CardTitle className="flex items-center gap-2 text-lg font-semibold text-white">
          <Layers className="h-5 w-5 text-purple-400" />
          Framework Overlap
        </CardTitle>
      </CardHeader>
      <CardContent>
        <div className="space-y-3">
          {overlaps.map((overlap, idx) => (
            <div key={idx} className="rounded-lg border border-white/15/50 bg-white/10/40 p-4">
              <div className="flex items-center gap-2 flex-wrap mb-2">
                {overlap.frameworks.map((framework) => (
                  <Badge key={framework} variant="secondary">
                    {framework}
                  </Badge>
                ))}
              </div>
              <p className="text-sm font-medium text-white mb-1">{overlap.requirement}</p>
              <p className="text-xs text-white/60 leading-relaxed">{overlap.sharedImplementation}</p>
            </div>
          ))}
        </div>
      </CardContent>
    </Card>
  );
}
