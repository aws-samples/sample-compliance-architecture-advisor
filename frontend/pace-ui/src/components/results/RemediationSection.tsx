import type { RemediationStep } from '../../../../shared/src/types/evaluation';
import { Card, CardContent, CardHeader, CardTitle } from '@/components/ui/card';
import { Badge } from '@/components/ui/badge';
import { ListChecks, Clock } from 'lucide-react';

interface RemediationSectionProps {
  remediationSteps: RemediationStep[] | null | undefined;
}

export function RemediationSection({ remediationSteps }: RemediationSectionProps) {
  const steps = Array.isArray(remediationSteps) ? remediationSteps : [];
  const sortedSteps = [...steps].sort((a, b) => a.step - b.step);

  const priorityVariant = (priority: string) => {
    switch (priority) {
      case 'immediate':
        return 'fail';
      case 'short-term':
        return 'partial';
      case 'long-term':
        return 'pass';
      default:
        return 'default';
    }
  };

  return (
    <Card className="bg-white/5 border-white/10">
      <CardHeader className="pb-4">
        <CardTitle className="flex items-center gap-2 text-lg font-semibold text-white">
          <ListChecks className="h-5 w-5 text-amber-300" />
          Remediation Plan ({sortedSteps.length} steps)
        </CardTitle>
      </CardHeader>
      <CardContent>
        <p className="mb-3 text-xs text-amber-300">AI-generated, not reviewed. Review before use.</p>
        {sortedSteps.length === 0 ? (
          <p className="text-white/60">No remediation actions required.</p>
        ) : (
          <div className="space-y-3">
            {sortedSteps.map((step) => (
              <div
                key={step.step}
                className="rounded-lg border border-white/15/50 bg-white/10/40 p-4"
              >
                <div className="flex items-start gap-3">
                  <span className="flex items-center justify-center h-6 w-6 rounded-full bg-[#f5b400]/20 text-amber-300 text-xs font-bold shrink-0 mt-0.5">
                    {step.step}
                  </span>
                  <div className="flex-1 min-w-0">
                    <p className="text-sm text-white leading-relaxed mb-2">{step.action}</p>
                    <div className="flex items-center gap-3">
                      <Badge variant={priorityVariant(step.priority) as 'pass' | 'partial' | 'fail' | 'default'}>
                        {step.priority.toUpperCase()}
                      </Badge>
                      <span className="inline-flex items-center gap-1 text-xs text-white0">
                        <Clock className="h-3 w-3" />
                        {step.estimatedEffort}
                      </span>
                    </div>
                  </div>
                </div>
              </div>
            ))}
          </div>
        )}
      </CardContent>
    </Card>
  );
}
