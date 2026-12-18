import { useQuery, useMutation, useQueryClient } from '@tanstack/react-query';
import { apiClient } from '@/lib/api-client';
import type { EvaluationListResponse, AnalysisResult } from '../../../shared/src/types/evaluation';

interface StartEvaluationRequest {
  serviceName: string;
}

interface StartEvaluationResponse {
  evaluationId: string;
  status: string;
}

interface EvaluationResultsResponse {
  evaluationId: string;
  status: string;
  currentStage?: string;
  serviceName: string;
  createdAt: string;
  results: AnalysisResult;
}

/**
 * TanStack Query hook for fetching evaluation list
 * Automatically handles caching, refetching, and loading states
 */
export function useEvaluations() {
  const { data, isLoading, error, refetch } = useQuery<EvaluationListResponse>({
    queryKey: ['evaluations'],
    queryFn: () => apiClient.get<EvaluationListResponse>('/api/pace/evaluations'),
  });

  return {
    evaluations: data?.evaluations,
    isLoading,
    error,
    refetch,
  };
}

/**
 * Mutation hook for starting a new evaluation
 * Invalidates evaluations list on success
 */
export function useStartEvaluation() {
  const queryClient = useQueryClient();

  return useMutation<StartEvaluationResponse, Error, StartEvaluationRequest>({
    mutationFn: (request) =>
      apiClient.post<StartEvaluationResponse>('/api/pace/evaluations', request),
    onSuccess: () => {
      // Invalidate evaluations list to refetch
      queryClient.invalidateQueries({ queryKey: ['evaluations'] });
    },
  });
}

/**
 * Mutation hook for deleting an evaluation
 * Invalidates evaluations list on success
 */
export function useDeleteEvaluation() {
  const queryClient = useQueryClient();

  return useMutation<{ message: string; evaluationId: string }, Error, string>({
    mutationFn: (evaluationId) =>
      apiClient.delete<{ message: string; evaluationId: string }>(`/api/pace/evaluations/${evaluationId}`),
    onSuccess: () => {
      queryClient.invalidateQueries({ queryKey: ['evaluations'] });
    },
  });
}

/**
 * TanStack Query hook for fetching evaluation results
 * Fetches full analysis results for a specific evaluation
 */
export function useEvaluationResults(evaluationId: string) {
  return useQuery<EvaluationResultsResponse>({
    queryKey: ['evaluations', evaluationId, 'results'],
    queryFn: () => apiClient.get<EvaluationResultsResponse>(`/api/pace/evaluations/${evaluationId}/results`),
    enabled: !!evaluationId,
    refetchOnWindowFocus: false,
  });
}
