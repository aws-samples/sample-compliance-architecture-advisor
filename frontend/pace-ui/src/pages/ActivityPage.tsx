import { Link } from 'react-router-dom';
import { useAuditEntries } from '@/hooks/useAudit';
import { Loader2, ArrowLeft, Activity } from 'lucide-react';
import { Alert } from '@/components/ui/alert';

const ACTION_LABELS: Record<string, string> = {
  evaluation_started: 'Started evaluation',
  evaluation_completed: 'Completed evaluation',
  policy_uploaded: 'Uploaded policy',
  policy_deleted: 'Deleted policy',
  comparison_run: 'Ran comparison',
};

export function ActivityPage() {
  const { data, isLoading, error } = useAuditEntries();

  if (isLoading) {
    return (
      <div className="flex items-center justify-center min-h-[400px]">
        <div className="text-center space-y-4">
          <Loader2 className="h-8 w-8 text-[#f5b400] animate-spin mx-auto" />
          <p className="text-sm font-medium text-white/85">Loading activity...</p>
        </div>
      </div>
    );
  }

  if (error) {
    return (
      <div className="max-w-5xl mx-auto space-y-4">
        <Link to="/" className="inline-flex items-center gap-2 text-amber-300 hover:text-amber-200 text-sm">
          <ArrowLeft className="h-4 w-4" />
          Back to Dashboard
        </Link>
        <Alert variant="destructive">
          <p className="font-medium">Unable to load activity feed</p>
          <p className="text-sm mt-1">
            {error instanceof Error ? error.message : 'Unknown error'}
          </p>
        </Alert>
      </div>
    );
  }

  const entries = data?.entries ?? [];

  return (
    <div className="space-y-6">
      <div className="flex items-center gap-3">
        <Activity className="h-6 w-6 text-[#f5b400]" />
        <h1 className="text-[32px] font-bold text-white">Activity</h1>
      </div>
      <p className="text-white/60">Audit trail of all PACE operations</p>

      {entries.length === 0 ? (
        <div className="text-center py-16 text-white/50">
          <Activity className="h-12 w-12 mx-auto mb-4 opacity-30" />
          <p>No activity recorded yet.</p>
        </div>
      ) : (
        <div className="border border-white/10 rounded-xl overflow-hidden">
          <table className="w-full text-sm">
            <thead>
              <tr className="bg-white/5 text-white/70 text-left">
                <th className="px-4 py-3 font-medium">Timestamp</th>
                <th className="px-4 py-3 font-medium">User</th>
                <th className="px-4 py-3 font-medium">Action</th>
                <th className="px-4 py-3 font-medium">Target</th>
                <th className="px-4 py-3 font-medium">Summary</th>
              </tr>
            </thead>
            <tbody className="divide-y divide-white/5">
              {entries.map((entry) => (
                <tr key={entry.id} className="hover:bg-white/[0.02] transition-colors">
                  <td className="px-4 py-3 text-white/60 whitespace-nowrap">
                    {new Date(entry.timestamp).toLocaleString()}
                  </td>
                  <td className="px-4 py-3 text-white/90 font-medium">
                    {entry.userId}
                  </td>
                  <td className="px-4 py-3 text-white/80">
                    {ACTION_LABELS[entry.action] ?? entry.action}
                  </td>
                  <td className="px-4 py-3 text-white/80">
                    {entry.serviceName ? (
                      entry.evaluationId ? (
                        <Link
                          to={`/evaluations/${entry.evaluationId}/results`}
                          className="text-amber-300 hover:text-amber-200 underline underline-offset-2"
                        >
                          {entry.serviceName}
                        </Link>
                      ) : (
                        entry.serviceName
                      )
                    ) : (
                      <span className="text-white/40">—</span>
                    )}
                  </td>
                  <td className="px-4 py-3 text-white/60 max-w-[300px] truncate">
                    {entry.resultSummary ?? '—'}
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      )}
    </div>
  );
}
