import { lazy, Suspense } from 'react';
import { useParams, Link } from 'react-router-dom';
import { useEvaluationResults, useEvaluations } from '@/hooks/useEvaluations';
import { hasReviewRecord } from '@/lib/review-actions';
import { groupByDomain } from '@/lib/compliance-status';
import { ComplianceMatrix } from '@/components/results/ComplianceMatrix';
import { ExecutiveSummary } from '@/components/results/ExecutiveSummary';
import { DomainAccordion } from '@/components/results/DomainAccordion';
import {
  ROISection,
  CostOptimizationsCard,
  FrameworkOverlapCard,
} from '@/components/results/CostOptimizationSection';
import { RemediationSection } from '@/components/results/RemediationSection';
import { Tabs, type TabDef } from '@/components/ui/tabs';
import { Loader2, ArrowLeft, ShieldCheck, ListChecks, DollarSign, Layers, ClipboardCheck } from 'lucide-react';
import { Alert } from '@/components/ui/alert';

const PDFDownloadButton = lazy(() => import('@/components/results/PDFDownloadButton'));

export function ResultsPage() {
  const { id } = useParams<{ id: string }>();
  const { data, isLoading, error } = useEvaluationResults(id || '');

  // The results API returns `status` but NOT `reviewStatus`, so determine
  // whether this eval has a finalized review record from the already-cached
  // evaluations list (TanStack Query key ['evaluations'], populated by the
  // dashboard). No new endpoint, same-origin, read-only. If the list isn't
  // loaded yet the match is undefined and the link simply doesn't render.
  const { evaluations } = useEvaluations();
  const reviewStatus = (evaluations ?? []).find((e: any) => e.id === id)?.reviewStatus;
  const showReviewLink = hasReviewRecord(reviewStatus);

  // Loading state
  if (isLoading) {
    return (
      <div className="flex items-center justify-center min-h-[400px]">
        <div className="text-center space-y-4">
          <Loader2 className="h-8 w-8 text-[#f5b400] animate-spin mx-auto" />
          <p className="text-sm font-medium text-white/85">Loading results...</p>
        </div>
      </div>
    );
  }

  // Error state
  if (error) {
    return (
      <div className="max-w-5xl mx-auto space-y-4">
        <Link to="/" className="inline-flex items-center gap-2 text-amber-300 hover:text-amber-200 text-sm">
          <ArrowLeft className="h-4 w-4" />
          Back to Dashboard
        </Link>
        <Alert variant="destructive">
          <p className="font-medium">Unable to load results</p>
          <p className="text-sm mt-1">
            {error instanceof Error ? error.message : 'Unknown error occurred'}
          </p>
        </Alert>
      </div>
    );
  }

  // Not found state
  if (!data || !data.results) {
    return (
      <div className="max-w-5xl mx-auto space-y-4">
        <Link to="/" className="inline-flex items-center gap-2 text-amber-300 hover:text-amber-200 text-sm">
          <ArrowLeft className="h-4 w-4" />
          Back to Dashboard
        </Link>
        <Alert>
          <p className="font-medium">No evaluation results</p>
          <p className="text-sm mt-1">
            Complete an evaluation from the Dashboard to view compliance analysis results.
          </p>
        </Alert>
      </div>
    );
  }

  // Success state
  // Backwards-compat: old evaluations don't have frameworkVerdicts or
  // per-gap framework field. Tolerate both shapes.
  const results = data.results as any;
  const hasMatrixData = Array.isArray(results.frameworkVerdicts) && results.frameworkVerdicts.length > 0;

  // Older evaluations have no per-framework verdicts — fall back to the
  // domain-grouped accordion for those.
  const domains = groupByDomain(results);

  const tabs: TabDef[] = [
    {
      id: 'matrix',
      label: 'Compliance Matrix',
      icon: <ShieldCheck className="h-4 w-4" />,
      content: hasMatrixData ? (
        <ComplianceMatrix
          verdicts={results.frameworkVerdicts}
          gaps={results.gaps || []}
          strengths={results.strengths || []}
        />
      ) : (
        // Fallback for older evaluations without per-framework verdicts.
        <DomainAccordion domains={domains} />
      ),
    },
    {
      id: 'remediation',
      label: 'Remediation Plan',
      icon: <ListChecks className="h-4 w-4" />,
      content: (
        <div className="space-y-6">
          <RemediationSection remediationSteps={results.remediationSteps} />
          <ROISection roiAnalysis={results.roiAnalysis} />
        </div>
      ),
    },
    {
      id: 'cost',
      label: 'Cost Optimizations',
      icon: <DollarSign className="h-4 w-4" />,
      content: <CostOptimizationsCard costOptimizations={results.costOptimizations} />,
    },
    {
      id: 'overlap',
      label: 'Framework Overlap',
      icon: <Layers className="h-4 w-4" />,
      content: <FrameworkOverlapCard frameworkOverlap={results.frameworkOverlap} />,
    },
  ];

  return (
    <div className="max-w-5xl mx-auto space-y-6 pb-12">
      {/* Page Header */}
      <div className="flex items-center justify-between">
        <Link to="/" className="inline-flex items-center gap-2 text-amber-300 hover:text-amber-200 text-sm">
          <ArrowLeft className="h-4 w-4" />
          Back to Dashboard
        </Link>

        <div className="flex items-center gap-3">
          {showReviewLink && (
            <Link
              to={`/evaluations/${id}/review`}
              className="inline-flex items-center gap-2 px-4 py-2 rounded-lg text-sm font-medium border border-white/15 text-white/85 hover:bg-white/10 transition-colors"
            >
              <ClipboardCheck className="h-4 w-4" />
              View review record
            </Link>
          )}

          <Suspense fallback={
            <button disabled className="inline-flex items-center gap-2 px-4 py-2 rounded-lg text-sm font-medium bg-white/15 text-white/60">
              <Loader2 className="h-4 w-4 animate-spin" />
              Loading PDF...
            </button>
          }>
            <PDFDownloadButton
              serviceName={data.serviceName}
              evaluationDate={data.createdAt}
              analysisResult={results}
            />
          </Suspense>
        </div>
      </div>

      {/* Executive Summary — verdict + rollup numbers, top of page */}
      <ExecutiveSummary
        serviceName={data.serviceName}
        createdAt={data.createdAt}
        analysisResult={results}
      />

      <Tabs tabs={tabs} defaultTab="matrix" />
    </div>
  );
}
