import { useQuery } from '@tanstack/react-query';
import { apiClient } from '@/lib/api-client';
import type { AuditListResponse } from '../../../shared/src/types/audit';

export function useAuditEntries() {
  return useQuery<AuditListResponse>({
    queryKey: ['audit'],
    queryFn: () => apiClient.get<AuditListResponse>('/api/pace/audit'),
    staleTime: 30_000,
  });
}
