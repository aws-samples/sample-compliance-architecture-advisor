import { useEffect, useRef, useState } from 'react';
import { useParams, Link } from 'react-router-dom';
import { useQueryClient } from '@tanstack/react-query';
import type { DispositionAction } from '../../../shared/src/types/review';
import {
  useReview,
  useDispositionAction,
  useApprove,
  useSendBack,
  useOverride,
  useAddNote,
  useAuditTrailDownload,
  reviewQueryKey,
} from '@/hooks/useReview';
import { useEvaluationStatus } from '@/hooks/useEvaluationStatus';
import { computeApproveGate, frameworksOf, isReadOnlyReview } from '@/lib/review-actions';
import { resolvePublishPhase } from '@/lib/publish-progress';
import { FrameworkReviewSection } from '@/components/review/FrameworkReviewSection';
import { EvaluationActionsBar } from '@/components/review/EvaluationActionsBar';
import { Alert } from '@/components/ui/alert';
import { Loader2, CheckCircle2, ArrowLeft, Download } from 'lucide-react';

/** How often to refetch the review + status while a publish is in flight. */
const PUBLISH_POLL_INTERVAL_MS = 3000;

export function ReviewPage() {
  const { id } = useParams<{ id: string }>();
  const evaluationId = id || '';
  const queryClient = useQueryClient();

  const { data, isLoading, error } = useReview(evaluationId);
  const dispositionAction = useDispositionAction(evaluationId);
  const approve = useApprove(evaluationId);
  const sendBack = useSendBack(evaluationId);
  const override = useOverride(evaluationId);
  const addNote = useAddNote(evaluationId);
  const auditTrail = useAuditTrailDownload(evaluationId);

  // Optimistic "publish initiated" flag — set the instant the 202 resolves,
  // cleared only by unmount. The authoritative outcome comes from polling.
  const [publishInitiated, setPublishInitiated] = useState(false);

  // While publishing, poll the status endpoint too — it carries the
  // fail-closed `failed` signal the review response does not.
  const { data: statusData } = useEvaluationStatus(
    publishInitiated ? evaluationId : null,
  );

  const phase = resolvePublishPhase({
    initiated: publishInitiated,
    reviewStatus: data?.reviewStatus,
    status: statusData?.status,
  });

  // Drive the review-query refetch on an interval until the publish is
  // terminal. Guarded against interval leaks (cleared on unmount / terminal).
  const intervalRef = useRef<ReturnType<typeof setInterval> | null>(null);
  useEffect(() => {
    const clear = () => {
      if (intervalRef.current !== null) {
        clearInterval(intervalRef.current);
        intervalRef.current = null;
      }
    };

    if (phase === 'publishing') {
      if (intervalRef.current === null) {
        intervalRef.current = setInterval(() => {
          queryClient.invalidateQueries({
            queryKey: reviewQueryKey(evaluationId),
          });
        }, PUBLISH_POLL_INTERVAL_MS);
      }
    } else {
      // idle or terminal — stop polling.
      clear();
    }

    return clear;
  }, [phase, evaluationId, queryClient]);

  const handleAction = (findingId: string, body: DispositionAction) => {
    dispositionAction.mutate({ findingId, body });
  };

  const handlePublish = () => {
    approve.mutate(undefined, {
      onSuccess: () => setPublishInitiated(true),
    });
  };

  // Retry re-enables the Publish button after a fail-closed terminal.
  const handleRetryPublish = () => {
    approve.reset();
    setPublishInitiated(false);
  };

  if (isLoading) {
    return (
      <div className="flex min-h-[400px] items-center justify-center">
        <div className="space-y-4 text-center">
          <Loader2 className="mx-auto h-8 w-8 animate-spin text-[#f5b400]" />
          <p className="text-sm font-medium text-white/85">Loading review…</p>
        </div>
      </div>
    );
  }

  if (error) {
    return (
      <div className="mx-auto max-w-5xl space-y-4">
        <Link to="/" className="inline-flex items-center gap-2 text-sm text-amber-300 hover:text-amber-200">
          <ArrowLeft className="h-4 w-4" />
          Back to Dashboard
        </Link>
        <Alert variant="destructive">
          <p className="font-medium">Unable to load review</p>
          <p className="mt-1 text-sm">
            {error instanceof Error ? error.message : 'Unknown error occurred'}
          </p>
        </Alert>
      </div>
    );
  }

  if (!data) {
    return (
      <div className="mx-auto max-w-5xl space-y-4">
        <Link to="/" className="inline-flex items-center gap-2 text-sm text-amber-300 hover:text-amber-200">
          <ArrowLeft className="h-4 w-4" />
          Back to Dashboard
        </Link>
        <Alert>
          <p className="font-medium">No review data</p>
        </Alert>
      </div>
    );
  }

  const frameworks = frameworksOf(data.raw);
  const gate = computeApproveGate(data.findings);
  const publishing = phase === 'publishing' || approve.isPending;
  // A finalized review (published/rejected) is a READ-ONLY review record: the
  // dispositions, justifications, and raw-vs-adjusted matrix stay visible and
  // the audit-trail export stays available, but no adjudication action can
  // mutate it. The active states (pending_review/in_review) stay editable and
  // the publish-progress flow is unchanged. The server is still authoritative.
  const readOnly = isReadOnlyReview(data.reviewStatus);
  const published = data.reviewStatus === 'published';
  const busy =
    readOnly ||
    dispositionAction.isPending ||
    approve.isPending ||
    sendBack.isPending ||
    override.isPending ||
    addNote.isPending ||
    publishing;

  return (
    <div className="mx-auto max-w-5xl space-y-6 pb-12">
      <div className="flex items-center justify-between">
        <Link to="/" className="inline-flex items-center gap-2 text-sm text-amber-300 hover:text-amber-200">
          <ArrowLeft className="h-4 w-4" />
          Back to Dashboard
        </Link>
      </div>

      <div>
        <h1 className="text-2xl font-bold text-white">
          {readOnly ? 'Review record' : 'Review'} — {data.serviceName}
        </h1>
        <p className="mt-1 text-sm text-white/60">
          {readOnly
            ? published
              ? 'Finalized review record — read-only. The dispositions, justifications, and raw-vs-adjusted verdicts below are the published record. Download the audit trail for the full notes and event timeline.'
              : 'Finalized review record — read-only. This review was rejected; the dispositions and verdicts below are the finalized record. Download the audit trail for the full notes and event timeline.'
            : 'Adjudicate each finding, then publish to remediate and publish the result. Adjusted verdicts update as dispositions change.'}
        </p>
      </div>

      {published ? (
        /* Finalized published record: one compact row — the published
           confirmation on the left, the audit-trail download on the right —
           instead of an empty actions bar stacked above a separate banner. */
        <div className="flex flex-wrap items-center gap-3 rounded-xl border border-emerald-400/20 bg-emerald-400/[0.06] p-4">
          <CheckCircle2 className="h-5 w-5 shrink-0 text-emerald-400" />
          <div className="min-w-0 flex-1">
            <p className="text-sm font-medium text-emerald-300">
              Published — this service is now a validated assessment.
            </p>
            <Link to="/" className="text-xs text-amber-300 hover:text-amber-200">
              Back to Dashboard
            </Link>
          </div>
          <button
            type="button"
            disabled={auditTrail.isPending}
            onClick={() => auditTrail.mutate()}
            className="ml-auto inline-flex shrink-0 items-center gap-1.5 rounded-md border border-white/10 bg-white/5 px-3 py-2 text-sm font-medium text-white/80 transition-colors hover:bg-white/10 disabled:cursor-not-allowed disabled:opacity-40"
          >
            <Download className="h-4 w-4" />
            {auditTrail.isPending ? 'Preparing…' : 'Audit trail'}
          </button>
        </div>
      ) : (
        <EvaluationActionsBar
          gate={gate}
          busy={busy}
          readOnly={readOnly}
          publishing={publishing}
          downloading={auditTrail.isPending}
          onApprove={handlePublish}
          onSendBack={(reason) => sendBack.mutate({ reason })}
          onOverride={(verdict, justification) =>
            override.mutate({ verdict, justification })
          }
          onAddNote={(note) => addNote.mutate({ note })}
          onAuditTrail={() => auditTrail.mutate()}
        />
      )}

      {/* Async publish progress — polled to a terminal outcome. */}
      {phase === 'publishing' && (
        <Alert>
          <Loader2 className="h-4 w-4 animate-spin" />
          <p className="pl-7 text-sm text-white/85">
            Publishing… remediating the open gaps and publishing the adjudicated
            result. This can take a minute or two.
          </p>
        </Alert>
      )}

      {phase === 'failed' && (
        <Alert variant="destructive">
          <p className="text-sm font-medium">
            Publish failed — remediation did not complete; nothing was published.
            You can retry.
          </p>
          <button
            type="button"
            onClick={handleRetryPublish}
            className="mt-2 inline-flex items-center gap-1.5 rounded-md border border-white/15 bg-white/5 px-3 py-1.5 text-xs font-medium text-white/85 hover:bg-white/10"
          >
            Retry
          </button>
        </Alert>
      )}

      {/* Synchronous publish error (SoD 403, gate 409, dispatch 500) — distinct
          from the async `failed` terminal above. */}
      {approve.isError && phase !== 'failed' && (
        <Alert variant="destructive">
          <p className="text-sm">
            {approve.error instanceof Error
              ? approve.error.message
              : 'Publish failed.'}
          </p>
        </Alert>
      )}

      {auditTrail.isError && (
        <Alert variant="destructive">
          <p className="text-sm">
            {auditTrail.error instanceof Error
              ? auditTrail.error.message
              : 'Audit trail download failed.'}
          </p>
        </Alert>
      )}

      <div className="space-y-2">
        {frameworks.map((framework) => (
          <FrameworkReviewSection
            key={framework}
            framework={framework}
            raw={data.raw[framework]}
            adjusted={data.adjusted[framework]}
            findings={data.findings}
            allFindings={data.findings}
            serverLinkages={data.linkages}
            onAction={handleAction}
            disabled={busy}
          />
        ))}
      </div>
    </div>
  );
}
