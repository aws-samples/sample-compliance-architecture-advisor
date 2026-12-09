import { useState, useMemo } from 'react';
import { useNavigate, Link } from 'react-router-dom';
import { Button } from '@/components/ui/button';
import { EvaluationForm } from '@/components/evaluations/EvaluationForm';
import { EvaluationStatusDisplay } from '@/components/evaluations/EvaluationStatusDisplay';
import { ComplianceRollup } from '@/components/dashboard/ComplianceRollup';
import { useEvaluationStore } from '@/stores/evaluation-store';
import { useAuthStore } from '@/stores/auth-store';
import { useEvaluations, useDeleteEvaluation } from '@/hooks/useEvaluations';
import { useFrameworks } from '@/hooks/useFrameworks';
import { isValidatedService, isPendingReview } from '@/lib/dashboard-filters';
import {
  Plus,
  Search,
  Loader2,
  ShieldCheck,
  ShieldAlert,
  ShieldX,
  Trash2,
  ArrowUpDown,
} from 'lucide-react';

type SortOption = 'newest' | 'oldest' | 'name-asc' | 'name-desc';

const VERDICT_CONFIG: Record<string, { label: string; color: string; icon: typeof ShieldCheck }> = {
  PASS: { label: 'Approved', color: 'text-emerald-400 bg-emerald-400/10 border-emerald-400/30', icon: ShieldCheck },
  PARTIAL: { label: 'Conditional', color: 'text-amber-400 bg-amber-400/10 border-amber-400/30', icon: ShieldAlert },
  FAIL: { label: 'Not Approved', color: 'text-red-400 bg-red-400/10 border-red-400/30', icon: ShieldX },
};

const FRAMEWORK_ABBREVIATIONS: Record<string, string> = {
  'FedRAMP High': 'FedRAMP',
  'CMMC Level 3': 'CMMC L3',
  'NIST 800-171': 'NIST',
  'ITAR': 'ITAR',
  'DFARS 7012': 'DFARS',
  'IL4': 'IL4',
  'IL5': 'IL5',
};

function abbreviateFramework(name: string): string {
  return FRAMEWORK_ABBREVIATIONS[name] || name.replace(/\s+/g, ' ').split(' ').slice(0, 2).join(' ');
}

export function DashboardPage() {
  const [showForm, setShowForm] = useState(false);
  const { activeEvaluationId, clearActiveEvaluation } = useEvaluationStore();
  const user = useAuthStore((state) => state.user);
  const canRunEvaluations = user?.groups.includes('forge-pace-admin') ?? false;
  const canReviewEvaluations = user?.groups.includes('forge-pace-reviewer') ?? false;
  const navigate = useNavigate();

  const { evaluations, isLoading } = useEvaluations();
  const deleteEvaluation = useDeleteEvaluation();
  const { frameworks } = useFrameworks();
  const [confirmingId, setConfirmingId] = useState<string | null>(null);

  const [searchQuery, setSearchQuery] = useState('');
  const [verdictFilter, setVerdictFilter] = useState<string | null>(null);
  const [deselectedFrameworks, setDeselectedFrameworks] = useState<Set<string>>(new Set());
  const [sortBy, setSortBy] = useState<SortOption>('newest');

  const handleEvaluationStarted = () => {
    setShowForm(false);
  };

  const handleEvaluationComplete = (evaluationId: string) => {
    navigate(`/evaluations/${evaluationId}/results`);
    clearActiveEvaluation();
  };

  // Validated Services: legacy `status === 'complete'` OR a review-published
  // eval (`reviewStatus === 'published'`, whose assessment `status` stays
  // `'pending_review'` — the review layer does not flip it). See
  // `lib/dashboard-filters.ts` for the predicate and the known follow-up:
  // a published eval currently shows its RAW `complianceVerdict`; carrying the
  // adjusted/adjudicated verdict into the list projection is a future
  // enhancement, out of scope here.
  const completed = useMemo(() => {
    return (evaluations ?? []).filter(isValidatedService);
  }, [evaluations]);

  // Evaluations awaiting human adjudication (pace-review-and-adjudication).
  // `reviewStatus` is added by the review layer; read defensively so older
  // records without it are simply not surfaced here. `'published'` is excluded,
  // so a published eval shows under Validated Services only, never both lists.
  const pendingReview = useMemo(() => {
    return (evaluations ?? []).filter(isPendingReview);
  }, [evaluations]);

  const filtered = useMemo(() => {
    let results = completed;

    if (searchQuery.trim()) {
      const q = searchQuery.toLowerCase();
      results = results.filter((e: any) => e.serviceName.toLowerCase().includes(q));
    }

    if (verdictFilter) {
      results = results.filter((e: any) => e.complianceVerdict === verdictFilter);
    }

    if (deselectedFrameworks.size > 0 && frameworks && frameworks.length > 0) {
      results = results.filter((e: any) =>
        e.policyIds?.some((id: string) => !deselectedFrameworks.has(id))
      );
    }

    switch (sortBy) {
      case 'oldest':
        results = [...results].sort(
          (a: any, b: any) => new Date(a.completedAt ?? a.createdAt).getTime() - new Date(b.completedAt ?? b.createdAt).getTime()
        );
        break;
      case 'name-asc':
        results = [...results].sort((a: any, b: any) => a.serviceName.localeCompare(b.serviceName));
        break;
      case 'name-desc':
        results = [...results].sort((a: any, b: any) => b.serviceName.localeCompare(a.serviceName));
        break;
      case 'newest':
      default:
        results = [...results].sort(
          (a: any, b: any) => new Date(b.completedAt ?? b.createdAt).getTime() - new Date(a.completedAt ?? a.createdAt).getTime()
        );
        break;
    }

    return results;
  }, [completed, searchQuery, verdictFilter, deselectedFrameworks, frameworks, sortBy]);

  const toggleFramework = (id: string) => {
    setDeselectedFrameworks((prev) => {
      const next = new Set(prev);
      if (next.has(id)) {
        next.delete(id);
      } else {
        next.add(id);
      }
      return next;
    });
  };

  const handleDelete = (e: React.MouseEvent, evaluationId: string) => {
    e.preventDefault();
    e.stopPropagation();
    if (confirmingId === evaluationId) {
      deleteEvaluation.mutate(evaluationId);
      setConfirmingId(null);
    } else {
      setConfirmingId(evaluationId);
    }
  };

  return (
    <div className="space-y-8">
      {/* Page Header with New Evaluation CTA */}
      <div className="flex items-start justify-between">
        <div>
          <h1 className="text-[32px] font-bold text-white mb-2">Dashboard</h1>
          <p className="text-white/60">PACE compliance evaluation workspace</p>
        </div>
        {canRunEvaluations && !activeEvaluationId && !showForm && (
          <Button
            onClick={() => setShowForm(true)}
            className="text-white"
          >
            <Plus className="h-4 w-4" />
            New Evaluation
          </Button>
        )}
      </div>

      {/* Compliance KPI Strip */}
      <ComplianceRollup />

      {/* Evaluation Section */}
      {activeEvaluationId && (
        <EvaluationStatusDisplay
          evaluationId={activeEvaluationId}
          onComplete={handleEvaluationComplete}
        />
      )}
      {showForm && !activeEvaluationId && (
        <EvaluationForm onStarted={handleEvaluationStarted} />
      )}

      {/* Pending Review — entry point into the adjudication UI */}
      {!activeEvaluationId && canReviewEvaluations && pendingReview.length > 0 && (
        <div className="space-y-3">
          <h2 className="text-2xl font-semibold text-white">Pending Review</h2>
          <p className="text-sm text-white/50">
            Assessed evaluations awaiting human adjudication before they publish.
          </p>
          <div className="grid gap-3">
            {pendingReview.map((e: any) => (
              <Link
                key={e.id}
                to={`/evaluations/${e.id}/review`}
                className="flex items-center gap-4 rounded-xl border border-amber-400/30 bg-amber-400/[0.06] p-4 transition-colors hover:bg-amber-400/[0.1] group"
              >
                <ShieldAlert className="h-5 w-5 shrink-0 text-amber-400" />
                <div className="min-w-0 flex-1">
                  <div className="truncate font-medium text-white group-hover:text-[#f5b400] transition-colors">
                    {e.serviceName}
                  </div>
                  <div className="mt-0.5 text-xs text-white/50">
                    {e.reviewStatus === 'in_review'
                      ? 'In review'
                      : 'Pending review'}
                    {e.gapCount != null && ` · ${e.gapCount} findings`}
                  </div>
                </div>
                <span className="rounded-full border border-amber-400/30 px-2.5 py-0.5 text-[11px] font-semibold text-amber-400">
                  Review
                </span>
              </Link>
            ))}
          </div>
        </div>
      )}

      {/* Validated Services (Hero) */}
      {!activeEvaluationId && (
        <div className="space-y-4">
          <h2 className="text-2xl font-semibold text-white">Validated Services</h2>
          <p className="text-sm text-white/50">
            Services evaluated by PACE with compliance status. These assessments ground ArchitectIQ recommendations.
          </p>

          {/* Search + Sort row */}
          <div className="flex items-center gap-3">
            <div className="relative flex-1 max-w-sm">
              <Search className="absolute left-3 top-1/2 -translate-y-1/2 h-4 w-4 text-white/40" />
              <input
                type="text"
                placeholder="Search services..."
                value={searchQuery}
                onChange={(e) => setSearchQuery(e.target.value)}
                className="w-full pl-9 pr-3 py-2 rounded-lg border border-white/10 bg-white/5 text-sm text-white placeholder:text-white/40 focus:outline-none focus:border-[#f5b400]/50 focus:ring-1 focus:ring-[#f5b400]/30 transition-colors"
              />
            </div>
            <div className="flex items-center gap-2 ml-auto">
              <ArrowUpDown className="h-3.5 w-3.5 text-white/40" />
              <label className="text-xs text-white/50">Sort:</label>
              <select
                value={sortBy}
                onChange={(e) => setSortBy(e.target.value as SortOption)}
                className="rounded-lg border border-white/10 bg-[#1a2b4a] text-sm text-white px-2.5 py-1.5 focus:outline-none focus:border-[#f5b400]/50 cursor-pointer"
              >
                <option value="newest" className="bg-[#1a2b4a] text-white">Newest first</option>
                <option value="oldest" className="bg-[#1a2b4a] text-white">Oldest first</option>
                <option value="name-asc" className="bg-[#1a2b4a] text-white">Name A–Z</option>
                <option value="name-desc" className="bg-[#1a2b4a] text-white">Name Z–A</option>
              </select>
            </div>
          </div>

          {/* Framework Multi-Select Filter */}
          {frameworks && frameworks.length > 0 && (
            <div className="flex flex-wrap items-center gap-2">
              {frameworks.map((fw) => {
                const isActive = !deselectedFrameworks.has(fw.id);
                return (
                  <div key={fw.id} className="relative group">
                    <button
                      onClick={() => toggleFramework(fw.id)}
                      className={`px-3 py-1 rounded-full text-xs font-medium border transition-colors ${
                        isActive
                          ? 'bg-[#f5b400]/15 border-[#f5b400]/60 text-[#f5b400]'
                          : 'border-white/10 text-white/50 hover:text-white/80'
                      }`}
                    >
                      {abbreviateFramework(fw.name)}
                    </button>
                    {/* Tooltip */}
                    <div className="absolute bottom-full left-1/2 -translate-x-1/2 mb-2 hidden group-hover:block z-20 pointer-events-none">
                      <div className="whitespace-nowrap rounded-lg border border-white/15 bg-[#0b1f3a] px-3 py-1.5 text-xs text-white/90 shadow-lg">
                        {fw.name} {fw.version}
                        {fw.description ? ` (${fw.description})` : ''}
                      </div>
                      <div className="absolute top-full left-1/2 -translate-x-1/2 border-4 border-transparent border-t-[#0b1f3a]" />
                    </div>
                  </div>
                );
              })}
            </div>
          )}

          {/* Verdict Filter Bar */}
          <div className="flex items-center gap-2">
            <button
              onClick={() => setVerdictFilter(null)}
              className={`px-3 py-1 rounded-full text-xs font-medium border transition-colors ${
                !verdictFilter
                  ? 'bg-white/15 border-white/30 text-white'
                  : 'border-white/10 text-white/50 hover:text-white/80'
              }`}
            >
              All ({completed.length})
            </button>
            {Object.entries(VERDICT_CONFIG).map(([key, cfg]) => {
              const count = completed.filter((e: any) => e.complianceVerdict === key).length;
              return (
                <button
                  key={key}
                  onClick={() => setVerdictFilter(verdictFilter === key ? null : key)}
                  className={`px-3 py-1 rounded-full text-xs font-medium border transition-colors ${
                    verdictFilter === key
                      ? cfg.color
                      : 'border-white/10 text-white/50 hover:text-white/80'
                  }`}
                >
                  {cfg.label} ({count})
                </button>
              );
            })}
          </div>

          {/* List */}
          {isLoading ? (
            <div className="flex items-center justify-center min-h-[200px]">
              <Loader2 className="h-8 w-8 text-[#f5b400] animate-spin" />
            </div>
          ) : filtered.length === 0 ? (
            <div className="text-center py-16 text-white/50">
              <ShieldCheck className="h-12 w-12 mx-auto mb-4 opacity-30" />
              <p>
                {searchQuery || verdictFilter || deselectedFrameworks.size > 0
                  ? 'No services match your filters.'
                  : 'No validated services yet. Run an evaluation above.'}
              </p>
            </div>
          ) : (
            <div className="grid gap-3">
              {filtered.map((e: any) => {
                const cfg = VERDICT_CONFIG[e.complianceVerdict] ?? VERDICT_CONFIG.FAIL;
                const Icon = cfg.icon;
                // Every validated-services card opens the rich multi-tab
                // Results screen. For a review-published eval, the Results page
                // itself surfaces a "View review record" link to the read-only
                // review page — the card no longer routes there directly.
                return (
                  <Link
                    key={e.id}
                    to={`/evaluations/${e.id}/results`}
                    className="flex items-center gap-4 p-4 rounded-xl border border-white/10 bg-white/[0.02] hover:bg-white/[0.05] transition-colors group"
                  >
                    <Icon className={`h-5 w-5 shrink-0 ${cfg.color.split(' ')[0]}`} />
                    <div className="flex-1 min-w-0">
                      <div className="font-medium text-white group-hover:text-[#f5b400] transition-colors truncate">
                        {e.serviceName}
                      </div>
                      <div className="text-xs text-white/50 mt-0.5">
                        Evaluated {new Date(e.completedAt ?? e.createdAt).toLocaleDateString()}
                        {e.gapCount != null && ` · ${e.gapCount} gaps`}
                        {e.strengthCount != null && ` · ${e.strengthCount} strengths`}
                      </div>
                    </div>
                    <span className={`px-2.5 py-0.5 rounded-full text-[11px] font-semibold border ${cfg.color}`}>
                      {cfg.label}
                    </span>
                    <button
                      onClick={(ev) => handleDelete(ev, e.id)}
                      onBlur={() => setConfirmingId(null)}
                      className={`flex items-center gap-1 px-2 py-1 rounded text-xs font-medium transition-colors ${
                        confirmingId === e.id
                          ? 'bg-red-500/20 text-red-400 border border-red-500/50'
                          : 'text-white/30 hover:text-red-400 hover:bg-red-500/10'
                      }`}
                      title={confirmingId === e.id ? 'Click again to confirm' : 'Delete evaluation'}
                    >
                      <Trash2 className="h-3.5 w-3.5" />
                      {confirmingId === e.id && <span>Confirm</span>}
                    </button>
                  </Link>
                );
              })}
            </div>
          )}
        </div>
      )}
    </div>
  );
}
