import { useQuery } from '@tanstack/react-query';
import { apiClient } from '@/lib/api-client';

export interface EvaluationStats {
  total: number;
  approved: number;
  conditionally_approved: number;
  not_approved: number;
  lastEvaluatedAt: string | null;
}

export function useEvaluationStats() {
  return useQuery<EvaluationStats>({
    queryKey: ['evaluation-stats'],
    queryFn: () => apiClient.get<EvaluationStats>('/api/pace/evaluations/stats'),
    staleTime: 60_000,
  });
}
