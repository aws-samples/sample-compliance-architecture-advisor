/**
 * override-verdict handler tests (pace-review-and-adjudication task 7.3).
 *
 * Covers auth (401), path validation (400), verdict-enum + missing-justification
 * validation (400), the not-found → 404 mapping, and the success shape. The
 * action layer is stubbed via the handler's `deps` seam (!22). The actor is
 * always the verified JWT sub — a body actor is never read. Runs OFFLINE.
 */
import { test, describe, beforeEach } from 'node:test';
import assert from 'node:assert/strict';

const actions = await import('../../lib/evaluation-actions.js');
const { EvaluationNotFoundError, JustificationRequiredError } = actions;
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
    path: '/api/pace/evaluations/e1/override',
    headers: { origin: 'http://localhost' },
    pathParameters:
      over.evaluationId !== undefined ? { evaluationId: over.evaluationId } : {},
    body: over.body,
    requestContext: { authorizer: { jwt: { claims } } },
  };
}

const validBody = JSON.stringify({ verdict: 'approved', justification: 'AO signed off' });

describe('override handler — auth + validation', () => {
  let restore: () => void;
  beforeEach(() => {
    restore = snapshot(deps);
    return () => restore();
  });

  test('401 when JWT has no sub', async () => {
    const res = await handler(event({ sub: undefined, evaluationId: 'e1', body: validBody }));
    assert.equal(res.statusCode, 401);
  });

  test('403 when the caller is not a reviewer (task 11, Req 10.1/10.3)', async () => {
    const res = await handler(
      event({ sub: 'u1', evaluationId: 'e1', body: validBody, groups: ['forge-pace-admin'] })
    );
    assert.equal(res.statusCode, 403);
  });

  test('400 when evaluationId missing', async () => {
    const res = await handler(event({ sub: 'u1', evaluationId: undefined, body: validBody }));
    assert.equal(res.statusCode, 400);
  });

  test('400 when justification missing', async () => {
    const res = await handler(
      event({ sub: 'u1', evaluationId: 'e1', body: JSON.stringify({ verdict: 'approved' }) })
    );
    assert.equal(res.statusCode, 400);
  });

  test('400 when justification is blank', async () => {
    const res = await handler(
      event({
        sub: 'u1',
        evaluationId: 'e1',
        body: JSON.stringify({ verdict: 'approved', justification: '   ' }),
      })
    );
    assert.equal(res.statusCode, 400);
  });

  test('400 when verdict is not in the enum', async () => {
    const res = await handler(
      event({
        sub: 'u1',
        evaluationId: 'e1',
        body: JSON.stringify({ verdict: 'totally_fine', justification: 'x' }),
      })
    );
    assert.equal(res.statusCode, 400);
  });

  test('400 on a smuggled actor field (strict)', async () => {
    const res = await handler(
      event({
        sub: 'u1',
        evaluationId: 'e1',
        body: JSON.stringify({ verdict: 'approved', justification: 'x', overriddenBy: 'attacker' }),
      })
    );
    assert.equal(res.statusCode, 400);
  });
});

describe('override handler — mapping + success', () => {
  let restore: () => void;
  beforeEach(() => {
    restore = snapshot(deps);
    return () => restore();
  });

  test('EvaluationNotFoundError → 404', async () => {
    deps.overrideVerdict = async () => {
      throw new EvaluationNotFoundError('e1');
    };
    const res = await handler(event({ sub: 'u1', evaluationId: 'e1', body: validBody }));
    assert.equal(res.statusCode, 404);
  });

  test('JustificationRequiredError → 400', async () => {
    deps.overrideVerdict = async () => {
      throw new JustificationRequiredError('need one');
    };
    const res = await handler(event({ sub: 'u1', evaluationId: 'e1', body: validBody }));
    assert.equal(res.statusCode, 400);
  });

  test('unexpected error → 500', async () => {
    deps.overrideVerdict = async () => {
      throw new Error('boom');
    };
    const res = await handler(event({ sub: 'u1', evaluationId: 'e1', body: validBody }));
    assert.equal(res.statusCode, 500);
  });

  test('200 recorded override; actor from JWT, raw+adjusted returned', async () => {
    let seenActor: string | undefined;
    deps.overrideVerdict = async (evaluationId, ctx, input) => {
      seenActor = ctx.actor;
      return {
        evaluationId,
        overrideVerdict: input.verdict,
        overrideJustification: input.justification,
        overriddenBy: ctx.actor,
        overriddenAt: '2024-01-01T00:00:00.000Z',
        raw: { 'NIST 800-171': 'not_approved' as const },
        adjusted: { 'NIST 800-171': 'approved' as const },
      };
    };

    const res = await handler(event({ sub: 'jwt-sub', evaluationId: 'e1', body: validBody }));
    assert.equal(res.statusCode, 200);
    const parsed = JSON.parse(res.body);
    assert.equal(parsed.overrideVerdict, 'approved');
    assert.equal(parsed.overriddenBy, 'jwt-sub');
    assert.deepEqual(parsed.raw, { 'NIST 800-171': 'not_approved' });
    assert.deepEqual(parsed.adjusted, { 'NIST 800-171': 'approved' });
    assert.equal(seenActor, 'jwt-sub');
  });
});
