import { useQuery } from '@tanstack/react-query';
import { apiClient } from '@/lib/api-client';
import { isTerminalStatus } from '@/lib/evaluation-status-actions';
import type { EvaluationStatusResponse } from '../../../shared/src/types/evaluation';

/** Polling cadence, in ms, for a non-terminal evaluation. */
export const STATUS_POLL_INTERVAL_MS = 2000;

/**
 * The `refetchInterval` decision, extracted so it is unit-testable without a
 * live query (this repo's Vitest runs in node, no jsdom). Returns `false` to
 * stop polling once the status is terminal (`complete` / `failed` /
 * `pending_review`) or the query is in error; otherwise the poll interval.
 */
export function statusRefetchInterval(
  status: string | undefined | null,
  hasError = false,
): number | false {
  if (isTerminalStatus(status) || hasError) {
    return false;
  }
  return STATUS_POLL_INTERVAL_MS;
}

/**
 * Polling hook for evaluation status.
 *
 * Refetches every 2 seconds until a terminal state is reached. Terminal states
 * are `complete`, `failed`, and `pending_review` — after the assess/remediate
 * split a finished assessment lands in `pending_review` (assessment done,
 * awaiting human review), so polling must stop there too or it would spin
 * forever on an evaluation that is never going to progress to `complete`.
 */
export function useEvaluationStatus(evaluationId: string | null) {
  const { data, isLoading, error } = useQuery<EvaluationStatusResponse>({
    queryKey: ['evaluation-status', evaluationId],
    queryFn: () =>
      apiClient.get<EvaluationStatusResponse>(
        `/api/pace/evaluations/${evaluationId}/status`
      ),
    enabled: !!evaluationId,
    refetchInterval: (query) =>
      statusRefetchInterval(query.state.data?.status, !!query.state.error),
  });

  return {
    data,
    isLoading,
    error,
  };
}
