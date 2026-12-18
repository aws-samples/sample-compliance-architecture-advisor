import { useQuery, useMutation, useQueryClient } from '@tanstack/react-query';
import { apiClient } from '../lib/api-client';
import type { PolicyListResponse, PolicyMetadata } from '../../../shared/src/types/policy';

/**
 * Hook for querying policy documents
 * @returns Query result with policies array
 */
export function usePolicies() {
  const { data, isLoading, error, refetch } = useQuery<PolicyListResponse>({
    queryKey: ['policies'],
    queryFn: () => apiClient.get<PolicyListResponse>('/api/pace/policies'),
  });

  return {
    policies: data?.policies || [],
    isLoading,
    error,
    refetch,
  };
}

interface UploadPolicyParams {
  file: File;
  metadata: {
    name: string;
    frameworkType: string;
    version: string;
    tags: string[];
  };
}

interface PresignedUrlResponse {
  presignedUrl: string;
  s3Key: string;
}

/**
 * Hook for uploading policy documents via presigned S3 URLs
 * 3-step flow: get presigned URL → PUT to S3 → POST metadata to API
 * @returns Mutation object for upload operation
 */
export function useUploadPolicy() {
  const queryClient = useQueryClient();

  return useMutation({
    mutationFn: async ({ file, metadata }: UploadPolicyParams) => {
      // Step 1: Get presigned URL from API
      const presignedResponse = await apiClient.post<PresignedUrlResponse>(
        '/api/pace/presigned-url',
        {
          filename: file.name,
          contentType: file.type || 'text/markdown',
        }
      );

      const { presignedUrl, s3Key } = presignedResponse;

      // Step 2: Upload file directly to S3 using presigned URL
      const uploadResponse = await fetch(presignedUrl, {
        method: 'PUT',
        body: file,
        headers: {
          'Content-Type': file.type || 'text/markdown',
        },
      });

      if (!uploadResponse.ok) {
        throw new Error(`S3 upload failed: ${uploadResponse.statusText}`);
      }

      // Step 3: Record policy metadata in DynamoDB
      const policyMetadata = await apiClient.post<PolicyMetadata>('/api/pace/policies', {
        name: metadata.name,
        s3Key,
        frameworkType: metadata.frameworkType,
        version: metadata.version,
        tags: metadata.tags,
        fileSize: file.size,
      });

      return policyMetadata;
    },
    onSuccess: () => {
      // Invalidate policies query to trigger refetch
      queryClient.invalidateQueries({ queryKey: ['policies'] });
    },
  });
}
