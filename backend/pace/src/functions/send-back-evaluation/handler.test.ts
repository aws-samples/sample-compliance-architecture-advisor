/**
 * send-back-evaluation handler tests (pace-review-and-adjudication task 7.2).
 *
 * Covers auth (401), path validation (400), bad-body (400), the
 * not-found → 404 mapping, and the success shape. The action layer is stubbed
 * via the handler's `deps` seam (!22). The actor is always the verified JWT
 * sub — a body actor is never read. Runs OFFLINE.
 */
import { test, describe, beforeEach } from 'node:test';
import assert from 'node:assert/strict';

const actions = await import('../../lib/evaluation-actions.js');
const { EvaluationNotFoundError } = actions;
const { REVIEWER_GROUP } = await import('../../lib/auth-claims.js');

const { handler, deps } = await import('./handler.js');

function snapshot<T extends object>(obj: T): () => void {
  const orig = { ...obj };
  return () => Object.assign(obj, orig);
}

function event(over: {
  sub?: string | undefined;
  evaluationId?: string | undefined;
  body?: string;
  groups?: string[];
} = {}): any {
  const claims =
    over.sub !== undefined
      ? { sub: over.sub, 'cognito:groups': over.groups ?? [REVIEWER_GROUP] }
      : {};
  return {
    httpMethod: 'POST',
    path: '/api/pace/evaluations/e1/send-back',
    headers: { origin: 'http://localhost' },
    pathParameters:
      over.evaluationId !== undefined ? { evaluationId: over.evaluationId } : {},
    body: over.body,
    requestContext: { authorizer: { jwt: { claims } } },
  };
}

describe('send-back handler — auth + params', () => {
  let restore: () => void;
  beforeEach(() => {
    restore = snapshot(deps);
    return () => restore();
  });

  test('401 when JWT has no sub', async () => {
    const res = await handler(event({ sub: undefined, evaluationId: 'e1' }));
    assert.equal(res.statusCode, 401);
  });

  test('403 when the caller is not a reviewer (task 11, Req 10.1/10.3)', async () => {
    const res = await handler(
      event({ sub: 'u1', evaluationId: 'e1', groups: ['forge-pace-admin'] })
    );
    assert.equal(res.statusCode, 403);
  });

  test('400 when evaluationId missing', async () => {
    const res = await handler(event({ sub: 'u1', evaluationId: undefined }));
    assert.equal(res.statusCode, 400);
  });

  test('400 on a body with an unmodeled field (strict)', async () => {
    const res = await handler(
      event({ sub: 'u1', evaluationId: 'e1', body: JSON.stringify({ sentBackBy: 'x' }) })
    );
    assert.equal(res.statusCode, 400);
  });

  test('400 on invalid JSON', async () => {
    const res = await handler(event({ sub: 'u1', evaluationId: 'e1', body: '{not json' }));
    assert.equal(res.statusCode, 400);
  });
});

describe('send-back handler — mapping + success', () => {
  let restore: () => void;
  beforeEach(() => {
    restore = snapshot(deps);
    return () => restore();
  });

  test('EvaluationNotFoundError → 404', async () => {
    deps.sendBackEvaluation = async () => {
      throw new EvaluationNotFoundError('e1');
    };
    const res = await handler(event({ sub: 'u1', evaluationId: 'e1' }));
    assert.equal(res.statusCode, 404);
  });

  test('unexpected error → 500', async () => {
    deps.sendBackEvaluation = async () => {
      throw new Error('boom');
    };
    const res = await handler(event({ sub: 'u1', evaluationId: 'e1' }));
    assert.equal(res.statusCode, 500);
  });

  test('200 { evaluationId, reviewStatus: rejected }; actor from JWT, reason passed', async () => {
    let seenActor: string | undefined;
    let seenReason: string | undefined;
    deps.sendBackEvaluation = async (evaluationId, ctx, opts) => {
      seenActor = ctx.actor;
      seenReason = opts?.reason;
      return {
        evaluationId,
        reviewStatus: 'rejected' as const,
        sentBackBy: ctx.actor,
        sentBackAt: '2024-01-01T00:00:00.000Z',
        ...(opts?.reason !== undefined ? { reason: opts.reason } : {}),
      };
    };

    const res = await handler(
      event({
        sub: 'jwt-sub',
        evaluationId: 'e1',
        // A smuggled actor is ignored; reason is a valid field.
        body: JSON.stringify({ reason: 're-run needed', sentBackBy: 'attacker' }),
      })
    );
    // The smuggled field makes the strict schema reject → 400. Confirm the
    // clean happy path separately below.
    assert.equal(res.statusCode, 400);

    const ok = await handler(
      event({ sub: 'jwt-sub', evaluationId: 'e1', body: JSON.stringify({ reason: 're-run needed' }) })
    );
    assert.equal(ok.statusCode, 200);
    const parsed = JSON.parse(ok.body);
    assert.equal(parsed.evaluationId, 'e1');
    assert.equal(parsed.reviewStatus, 'rejected');
    assert.equal(seenActor, 'jwt-sub');
    assert.equal(seenReason, 're-run needed');
  });
});
