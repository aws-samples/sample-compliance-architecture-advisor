import { test, describe, beforeEach } from 'node:test';
import assert from 'node:assert/strict';

process.env.DOCUMENTS_BUCKET = 'test-bucket';
process.env.VALIDATED_PREFIX = 'validated-services/';
process.env.KB_ID = 'kb-123';
process.env.VALIDATED_DATA_SOURCE_ID = 'ds-456';
process.env.AWS_REGION ||= 'us-east-1';

const { handler, deps } = await import('./handler.js');

function snapshot<T extends object>(obj: T): () => void {
  const orig = { ...obj };
  return () => Object.assign(obj, orig);
}

describe('process-approval worker', () => {
  let restore: () => void;
  beforeEach(() => {
    restore = snapshot(deps);
    return () => restore();
  });

  test('passes only the evaluation id and env-derived publish config', async () => {
    let seen: Record<string, unknown> = {};
    deps.processApproval = (async (
      evaluationId: string,
      publishConfig: Parameters<typeof deps.processApproval>[1]
    ) => {
      seen = { evaluationId, publishConfig };
      return {
        evaluationId,
        reviewStatus: 'published' as const,
        approver: 'persisted-approver',
        adjusted: {},
        s3Key: 'validated-services/amazon-s3.md',
        ingestionJobId: null,
      };
    }) as typeof deps.processApproval;

    await handler({ evaluationId: 'e1' });

    assert.equal(seen.evaluationId, 'e1');
    assert.deepEqual(seen.publishConfig, {
      bucket: 'test-bucket',
      prefix: 'validated-services/',
      kbId: 'kb-123',
      dataSourceId: 'ds-456',
    });
  });

  test('propagates processing failures so the invocation is retried', async () => {
    deps.processApproval = (async () => {
      throw new Error('Remediation phase failed after approval');
    }) as typeof deps.processApproval;

    await assert.rejects(
      () => handler({ evaluationId: 'e1' }),
      /Remediation phase failed/
    );
  });

  test('already-published delivery is a clean no-op', async () => {
    let called = false;
    deps.processApproval = (async (evaluationId: string) => {
      called = true;
      return {
        evaluationId,
        reviewStatus: 'published' as const,
        approver: 'persisted-approver',
        adjusted: {},
        s3Key: '',
        ingestionJobId: null,
        alreadyPublished: true,
      };
    }) as typeof deps.processApproval;

    await handler({ evaluationId: 'e1' });
    assert.equal(called, true);
  });

  test('missing evaluation id returns without processing', async () => {
    let called = false;
    deps.processApproval = (async () => {
      called = true;
      return {} as never;
    }) as typeof deps.processApproval;

    await handler({} as { evaluationId: string });
    assert.equal(called, false);
  });
});
