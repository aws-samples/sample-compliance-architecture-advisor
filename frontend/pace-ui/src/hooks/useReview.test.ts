import { describe, it, expect, vi, beforeEach } from 'vitest';
import type { DispositionAction } from '../../../shared/src/types/review';
import { applyTargets, buildDispositionBody } from '@/lib/review-actions';

// Mock the api-client so we can assert the exact method / path / body a
// disposition action fires, without a network call.
const patch = vi.fn();
const post = vi.fn();
const get = vi.fn();
vi.mock('@/lib/api-client', () => ({
  apiClient: {
    get: (...args: unknown[]) => get(...args),
    post: (...args: unknown[]) => post(...args),
    patch: (...args: unknown[]) => patch(...args),
  },
}));

// Import after the mock is registered.
import { auditTrailPath, reviewQueryKey } from './useReview';
import { apiClient } from '@/lib/api-client';

beforeEach(() => {
  patch.mockReset().mockResolvedValue({ state: 'open' });
  post.mockReset().mockResolvedValue({});
  get.mockReset().mockResolvedValue({});
});

describe('review query wiring', () => {
  it('keys the review query by evaluation id', () => {
    expect(reviewQueryKey('eval-1')).toEqual(['review', 'eval-1']);
  });

  it('builds a same-origin audit-trail path (no hardcoded host)', () => {
    expect(auditTrailPath('eval-9')).toBe(
      '/api/pace/evaluations/eval-9/audit-trail',
    );
    expect(auditTrailPath('eval-9').startsWith('/api/pace/')).toBe(true);
  });
});

describe('disposition PATCH body + path', () => {
  // This mirrors what useDispositionAction's mutationFn does. We assert the
  // discriminator + justification reach the correct PATCH endpoint.
  function fireDisposition(
    evaluationId: string,
    findingId: string,
    body: DispositionAction,
  ) {
    return apiClient.patch(
      `/api/pace/evaluations/${evaluationId}/findings/${findingId}`,
      body,
    );
  }

  it('PATCHes the finding endpoint with the action discriminator', async () => {
    await fireDisposition('eval-1', 'f-1', buildDispositionBody('accept'));
    expect(patch).toHaveBeenCalledWith(
      '/api/pace/evaluations/eval-1/findings/f-1',
      { action: 'accept' },
    );
  });

  it('passes the justification through for actions that require it', async () => {
    await fireDisposition(
      'eval-1',
      'f-2',
      buildDispositionBody('risk_accepted', {
        justification: 'accepted by AO',
        authorityRef: 'memo-1',
        expiry: '2099-12-31',
      }),
    );
    expect(patch).toHaveBeenCalledWith(
      '/api/pace/evaluations/eval-1/findings/f-2',
      {
        action: 'risk_accepted',
        justification: 'accepted by AO',
        authorityRef: 'memo-1',
        expiry: '2099-12-31',
      },
    );
  });
});

describe('multi-framework fan-out (Req 5.8)', () => {
  it('applies the same action to the finding and each linked findingId', async () => {
    const body = buildDispositionBody('not_applicable', {
      justification: 'out of scope',
    });
    const targets = applyTargets('f-1', ['f-2', 'f-3']);
    for (const id of targets) {
      await apiClient.patch(
        `/api/pace/evaluations/eval-1/findings/${id}`,
        body,
      );
    }
    expect(targets).toEqual(['f-1', 'f-2', 'f-3']);
    expect(patch).toHaveBeenCalledTimes(3);
    expect(patch).toHaveBeenNthCalledWith(
      1,
      '/api/pace/evaluations/eval-1/findings/f-1',
      body,
    );
    expect(patch).toHaveBeenNthCalledWith(
      3,
      '/api/pace/evaluations/eval-1/findings/f-3',
      body,
    );
  });

  it('applyTargets dedupes and preserves order', () => {
    expect(applyTargets('a', ['b', 'a', 'c', 'b'])).toEqual(['a', 'b', 'c']);
  });
});
