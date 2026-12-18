import { useQuery, useMutation, useQueryClient } from '@tanstack/react-query';
import { apiClient } from '@/lib/api-client';
import { auditTrailFilename, downloadJson } from '@/lib/download-json';
import type {
  ApproveResponse,
  Disposition,
  DispositionAction,
  ReviewResponse,
} from '../../../shared/src/types/review';

/** Query key for one evaluation's review payload. */
export function reviewQueryKey(evaluationId: string) {
  return ['review', evaluationId] as const;
}

/**
 * GET /api/pace/evaluations/{id}/review — the raw + adjusted verdict matrices
 * and the findings-with-dispositions that drive the review UI.
 */
export function useReview(evaluationId: string) {
  return useQuery<ReviewResponse>({
    queryKey: reviewQueryKey(evaluationId),
    queryFn: () =>
      apiClient.get<ReviewResponse>(
        `/api/pace/evaluations/${evaluationId}/review`,
      ),
    enabled: !!evaluationId,
    refetchOnWindowFocus: false,
  });
}

export interface DispositionActionVars {
  findingId: string;
  body: DispositionAction;
}

/**
 * PATCH /api/pace/evaluations/{id}/findings/{findingId} with the discriminated
 * action body. On success the review query is invalidated so the server-
 * recomputed adjusted matrix and dispositions are refetched — this delivers
 * "live adjusted-badge updates as dispositions change" (the server recomputes,
 * the UI refetches; the badges are never derived client-side).
 */
export function useDispositionAction(evaluationId: string) {
  const queryClient = useQueryClient();

  return useMutation<Disposition, Error, DispositionActionVars>({
    mutationFn: ({ findingId, body }) =>
      apiClient.patch<Disposition>(
        `/api/pace/evaluations/${evaluationId}/findings/${findingId}`,
        body,
      ),
    onSuccess: () => {
      queryClient.invalidateQueries({ queryKey: reviewQueryKey(evaluationId) });
    },
  });
}

/** POST /api/pace/evaluations/{id}/approve — the publish gate. */
export function useApprove(evaluationId: string) {
  const queryClient = useQueryClient();

  return useMutation<ApproveResponse, Error, void>({
    mutationFn: () =>
      apiClient.post<ApproveResponse>(
        `/api/pace/evaluations/${evaluationId}/approve`,
        {},
      ),
    onSuccess: () => {
      queryClient.invalidateQueries({ queryKey: reviewQueryKey(evaluationId) });
      queryClient.invalidateQueries({ queryKey: ['evaluations'] });
    },
  });
}

/** POST /api/pace/evaluations/{id}/send-back — return for a fresh assessment. */
export function useSendBack(evaluationId: string) {
  const queryClient = useQueryClient();

  return useMutation<{ evaluationId: string }, Error, { reason?: string }>({
    mutationFn: (vars) =>
      apiClient.post<{ evaluationId: string }>(
        `/api/pace/evaluations/${evaluationId}/send-back`,
        vars,
      ),
    onSuccess: () => {
      queryClient.invalidateQueries({ queryKey: reviewQueryKey(evaluationId) });
      queryClient.invalidateQueries({ queryKey: ['evaluations'] });
    },
  });
}

/** POST /api/pace/evaluations/{id}/override — explicit headline verdict. */
export function useOverride(evaluationId: string) {
  const queryClient = useQueryClient();

  return useMutation<
    { evaluationId: string },
    Error,
    { verdict: string; justification: string }
  >({
    mutationFn: (vars) =>
      apiClient.post<{ evaluationId: string }>(
        `/api/pace/evaluations/${evaluationId}/override`,
        vars,
      ),
    onSuccess: () => {
      queryClient.invalidateQueries({ queryKey: reviewQueryKey(evaluationId) });
    },
  });
}

/** POST /api/pace/evaluations/{id}/note — session-level documentation. */
export function useAddNote(evaluationId: string) {
  const queryClient = useQueryClient();

  return useMutation<{ evaluationId: string }, Error, { note: string }>({
    mutationFn: (vars) =>
      apiClient.post<{ evaluationId: string }>(
        `/api/pace/evaluations/${evaluationId}/note`,
        vars,
      ),
    onSuccess: () => {
      queryClient.invalidateQueries({ queryKey: reviewQueryKey(evaluationId) });
    },
  });
}

/**
 * The audit-trail export URL (GET .../audit-trail). Returned as a path so the
 * caller can open it same-origin without hardcoding an API host.
 */
export function auditTrailPath(evaluationId: string): string {
  return `/api/pace/evaluations/${evaluationId}/audit-trail`;
}

/**
 * GET .../audit-trail as a *lazy* mutation (runs on click, not on mount).
 *
 * A browser navigating to the href directly (the old `<a href>`) sends no
 * Authorization header — the id token lives in sessionStorage and is only
 * attached by api-client's fetch wrapper — so the JWT authorizer 401s. Here
 * we fetch through `apiClient` (token attached) and hand the parsed JSON
 * "assessment package" to a client-side file download instead of navigating
 * the browser to an authed endpoint. The token never touches a URL.
 */
export function useAuditTrailDownload(evaluationId: string) {
  return useMutation<unknown, Error, void>({
    mutationFn: () => apiClient.get<unknown>(auditTrailPath(evaluationId)),
    onSuccess: (data) => {
      downloadJson(auditTrailFilename(evaluationId), data);
    },
  });
}
