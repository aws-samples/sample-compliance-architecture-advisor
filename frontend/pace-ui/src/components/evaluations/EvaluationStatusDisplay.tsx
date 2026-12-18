import { useEvaluationStatus } from '@/hooks/useEvaluationStatus';
import { useEffect } from 'react';
import { useNavigate } from 'react-router-dom';
import { useEvaluationStore } from '@/stores/evaluation-store';
import { useAuthStore } from '@/stores/auth-store';
import { resolveStatusAction } from '@/lib/evaluation-status-actions';
import { EvaluationStepper } from './EvaluationStepper';

interface EvaluationStatusDisplayProps {
  evaluationId: string;
  onComplete?: (evaluationId: string) => void;
}

export function EvaluationStatusDisplay({
  evaluationId,
  onComplete,
}: EvaluationStatusDisplayProps) {
  const { data, error } = useEvaluationStatus(evaluationId);
  const clearActiveEvaluation = useEvaluationStore((s) => s.clearActiveEvaluation);
  const canReview = useAuthStore((s) =>
    s.user?.groups.includes('forge-pace-reviewer') ?? false
  );
  const navigate = useNavigate();

  // One effect decides the terminal outcome, driven by the pure helper so the
  // three states (complete / ready-for-review / failed) stay mutually exclusive
  // and each fires exactly once. Guarding on data?.status/error keeps it from
  // looping. Behaviour for `complete` and `failed` is unchanged; the new branch
  // is `pending_review` (assessment done, awaiting review).
  const action = resolveStatusAction(data?.status, evaluationId, !!error);

  useEffect(() => {
    switch (action.kind) {
      case 'complete':
        onComplete?.(evaluationId);
        return;
      case 'ready_for_review':
        // Assessment is done and awaiting review: clear the active evaluation
        // so the dashboard banner/stepper goes away and the New Evaluation
        // button returns, then route the reviewer to adjudicate the findings.
        clearActiveEvaluation();
        if (canReview) {
          navigate(action.reviewPath);
        } else {
          navigate('/');
        }
        return;
      case 'failed': {
        // Delay the clear so the user can read the error first.
        const timeout = setTimeout(() => clearActiveEvaluation(), 5000);
        return () => clearTimeout(timeout);
      }
      default:
        return;
    }
    // `action` is derived purely from the status/error inputs below; keying the
    // effect on those keeps each terminal transition firing once.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [action.kind, evaluationId, onComplete, clearActiveEvaluation, navigate, canReview]);

  const failed = data?.status === 'failed' || !!error;
  const errorMessage = error instanceof Error ? error.message : undefined;

  return (
    <div className="flex items-center justify-center">
      <div className="rounded-xl border border-white/10 bg-white/5 p-8 w-full max-w-3xl">
        <h2 className="text-lg font-semibold text-white text-center mb-6">
          Evaluating Compliance
        </h2>
        <EvaluationStepper
          status={data?.status}
          currentStage={data?.currentStage}
          failed={failed}
          errorMessage={errorMessage}
        />
      </div>
    </div>
  );
}
