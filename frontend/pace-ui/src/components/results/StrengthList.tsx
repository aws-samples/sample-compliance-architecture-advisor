import type { StrengthFinding } from '../../../../shared/src/types/evaluation';
import { CheckCircle2 } from 'lucide-react';

interface StrengthListProps {
  strengths: StrengthFinding[];
}

export function StrengthList({ strengths }: StrengthListProps) {
  if (strengths.length === 0) return null;

  return (
    <div>
      <h4 className="flex items-center gap-2 font-semibold text-green-400 mb-3">
        <CheckCircle2 className="h-4 w-4" />
        Strengths ({strengths.length})
      </h4>
      <div className="space-y-3">
        {strengths.map((strength, idx) => (
          <div
            key={idx}
            className="rounded-lg border border-white/15/50 bg-white/10/40 p-4"
          >
            <p className="text-sm text-white leading-relaxed mb-2">{strength.finding}</p>
            <p className="text-xs text-white0 font-mono">{strength.policyCitation}</p>
          </div>
        ))}
      </div>
    </div>
  );
}
