import { Check, Loader2, AlertCircle, FileText, Search, Lightbulb } from 'lucide-react';

const STEPS = [
  { label: 'Loading Frameworks', stage: 'Loading compliance frameworks...', icon: FileText },
  { label: 'Analyzing Gaps', stage: 'Analyzing compliance gaps...', icon: Search },
  { label: 'Generating Recommendations', stage: 'Generating recommendations...', icon: Lightbulb },
] as const;

type StepStatus = 'pending' | 'active' | 'complete';

function resolveStepStatuses(
  status: string | undefined,
  currentStage: string | undefined,
): StepStatus[] {
  if (status === 'complete') return ['complete', 'complete', 'complete'];
  if (status === 'failed' || !status) return ['pending', 'pending', 'pending'];

  const activeIndex = STEPS.findIndex((s) => s.stage === currentStage);
  return STEPS.map((_, i) => {
    if (i < activeIndex) return 'complete';
    if (i === activeIndex) return 'active';
    return 'pending';
  });
}

interface EvaluationStepperProps {
  status?: string;
  currentStage?: string;
  failed?: boolean;
  errorMessage?: string;
}

export function EvaluationStepper({
  status,
  currentStage,
  failed,
  errorMessage,
}: EvaluationStepperProps) {
  const stepStatuses = resolveStepStatuses(status, currentStage);

  return (
    <div className="w-full max-w-2xl mx-auto">
      {/* Steps */}
      <div className="flex items-start justify-between relative">
        {/* Connector lines (behind the icons) */}
        <div className="absolute top-5 left-0 right-0 flex px-[60px]">
          {[0, 1].map((i) => (
            <div key={i} className="flex-1 h-0.5 mx-2">
              <div
                className={`h-full transition-colors duration-500 ${
                  stepStatuses[i] === 'complete' ? 'bg-[#f5b400]' : 'bg-white/15'
                }`}
              />
            </div>
          ))}
        </div>

        {STEPS.map((step, i) => {
          const stepStatus = stepStatuses[i];
          const Icon = step.icon;

          return (
            <div key={step.stage} className="flex flex-col items-center z-10 flex-1">
              {/* Icon circle */}
              <div
                className={`
                  relative flex items-center justify-center w-10 h-10 rounded-full border-2 transition-all duration-500
                  ${stepStatus === 'complete' ? 'bg-[#f5b400] border-[#f5b400]' : ''}
                  ${stepStatus === 'active' ? 'border-[#f5b400] bg-white/5' : ''}
                  ${stepStatus === 'pending' ? 'border-white/15 bg-white/5' : ''}
                `}
              >
                {stepStatus === 'complete' && (
                  <Check className="h-5 w-5 text-white" />
                )}
                {stepStatus === 'active' && (
                  <Loader2 className="h-5 w-5 text-[#f5b400] animate-spin" />
                )}
                {stepStatus === 'pending' && (
                  <Icon className="h-4 w-4 text-white/40" />
                )}

                {stepStatus === 'active' && (
                  <span className="absolute -inset-1 rounded-full border-2 border-[#f5b400]/30 animate-pulse" />
                )}
              </div>

              {/* Label */}
              <span
                className={`mt-3 text-xs font-medium text-center leading-tight ${
                  stepStatus === 'complete' ? 'text-amber-300' :
                  stepStatus === 'active' ? 'text-white' :
                  'text-white/40'
                }`}
              >
                {step.label}
              </span>
            </div>
          );
        })}
      </div>

      {/* Active stage message */}
      {!failed && status !== 'complete' && (
        <div className="mt-8 text-center" aria-live="polite">
          <p className="text-sm text-white/60">
            {currentStage || 'Starting analysis...'}
          </p>
        </div>
      )}

      {/* Complete message */}
      {status === 'complete' && (
        <div className="mt-8 text-center">
          <p className="text-sm text-emerald-400 font-medium">Analysis complete</p>
        </div>
      )}

      {/* Error state */}
      {failed && (
        <div className="mt-8 flex items-center justify-center gap-2">
          <AlertCircle className="h-4 w-4 text-red-500" />
          <p className="text-sm text-red-400 font-medium">
            {errorMessage || 'Analysis failed'}
          </p>
        </div>
      )}
    </div>
  );
}
