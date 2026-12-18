import { useEvaluationStats } from '@/hooks/useEvaluationStats';
import { ShieldCheck, ShieldAlert, ShieldX, Clock } from 'lucide-react';

function timeAgo(iso: string): string {
  const ms = Date.now() - new Date(iso).getTime();
  const hours = Math.floor(ms / 3_600_000);
  if (hours < 1) return 'just now';
  if (hours < 24) return `${hours}h ago`;
  return `${Math.floor(hours / 24)}d ago`;
}

export function ComplianceRollup() {
  const { data, isLoading } = useEvaluationStats();

  if (isLoading || !data) return null;

  const tiles = [
    {
      label: 'Services Validated',
      value: data.total,
      icon: ShieldCheck,
      color: 'text-white',
    },
    {
      label: 'Approved',
      value: data.approved,
      icon: ShieldCheck,
      color: 'text-emerald-400',
    },
    {
      label: 'Conditionally Approved',
      value: data.conditionally_approved,
      icon: ShieldAlert,
      color: 'text-amber-400',
    },
    {
      label: 'Not Approved',
      value: data.not_approved,
      icon: ShieldX,
      color: 'text-red-400',
    },
  ];

  return (
    <div className="grid grid-cols-2 lg:grid-cols-5 gap-4">
      {tiles.map((tile) => (
        <div
          key={tile.label}
          className="rounded-xl border border-white/10 bg-white/[0.03] p-4 flex items-center gap-3"
        >
          <tile.icon className={`h-5 w-5 ${tile.color} shrink-0`} />
          <div>
            <div className={`text-2xl font-bold ${tile.color}`}>
              {tile.value}
            </div>
            <div className="text-xs text-white/50">{tile.label}</div>
          </div>
        </div>
      ))}
      <div className="rounded-xl border border-white/10 bg-white/[0.03] p-4 flex items-center gap-3">
        <Clock className="h-5 w-5 text-white/60 shrink-0" />
        <div>
          <div className="text-sm font-medium text-white/80">
            {data.lastEvaluatedAt ? timeAgo(data.lastEvaluatedAt) : '—'}
          </div>
          <div className="text-xs text-white/50">Last Evaluation</div>
        </div>
      </div>
    </div>
  );
}
