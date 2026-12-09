import { useQuery } from '@tanstack/react-query';
import { apiClient } from '@/lib/api-client';

interface FrameworkMetadata {
  id: string;
  name: string;
  version: string;
  description?: string;
  controlCount?: number;
  s3Key: string;
  families?: string[];
  createdAt: string;
  updatedAt: string;
}

interface FrameworkListResponse {
  frameworks: FrameworkMetadata[];
}

/**
 * TanStack Query hook for fetching compliance frameworks
 * Automatically handles caching, refetching, and loading states
 */
export function useFrameworks() {
  const { data, isLoading, error, refetch } = useQuery<FrameworkListResponse>({
    queryKey: ['frameworks'],
    queryFn: () => apiClient.get<FrameworkListResponse>('/api/pace/frameworks'),
  });

  return {
    frameworks: data?.frameworks,
    isLoading,
    error,
    refetch,
  };
}
