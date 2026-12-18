/**
 * add-review-note handler tests (pace-review-and-adjudication task 7.4).
 *
 * Covers auth (401), path validation (400), empty-note (400), the
 * not-found → 404 mapping, and the success shape. The action layer is stubbed
 * via the handler's `deps` seam (!22). The author is always the verified JWT
 * sub — a body author is never read. Runs OFFLINE.
 */
import { test, describe, beforeEach } from 'node:test';
import assert from 'node:assert/strict';

const actions = await import('../../lib/evaluation-actions.js');
const { EvaluationNotFoundError, EmptyNoteError } = actions;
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
  // Cognito groups on the verified claims. Defaults to the reviewer group so
  // an authenticated caller is authorized; override to [] to test the 403.
  groups?: string[];
} = {}): any {
  const claims =
    over.sub !== undefined
      ? { sub: over.sub, 'cognito:groups': over.groups ?? [REVIEWER_GROUP] }
      : {};
  return {
    httpMethod: 'POST',
    path: '/api/pace/evaluations/e1/note',
    headers: { origin: 'http://localhost' },
    pathParameters:
      over.evaluationId !== undefined ? { evaluationId: over.evaluationId } : {},
    body: over.body,
    requestContext: { authorizer: { jwt: { claims } } },
  };
}

const validBody = JSON.stringify({ note: 'Confirmed with the AO.' });

describe('add-note handler — auth + validation', () => {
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

  test('400 when note missing', async () => {
    const res = await handler(
      event({ sub: 'u1', evaluationId: 'e1', body: JSON.stringify({}) })
    );
    assert.equal(res.statusCode, 400);
  });

  test('400 when note is blank', async () => {
    const res = await handler(
      event({ sub: 'u1', evaluationId: 'e1', body: JSON.stringify({ note: '   ' }) })
    );
    assert.equal(res.statusCode, 400);
  });

  test('400 on a smuggled author field (strict)', async () => {
    const res = await handler(
      event({
        sub: 'u1',
        evaluationId: 'e1',
        body: JSON.stringify({ note: 'hi', author: 'attacker' }),
      })
    );
    assert.equal(res.statusCode, 400);
  });
});

describe('add-note handler — mapping + success', () => {
  let restore: () => void;
  beforeEach(() => {
    restore = snapshot(deps);
    return () => restore();
  });

  test('EvaluationNotFoundError → 404', async () => {
    deps.addReviewNote = async () => {
      throw new EvaluationNotFoundError('e1');
    };
    const res = await handler(event({ sub: 'u1', evaluationId: 'e1', body: validBody }));
    assert.equal(res.statusCode, 404);
  });

  test('EmptyNoteError → 400', async () => {
    deps.addReviewNote = async () => {
      throw new EmptyNoteError();
    };
    const res = await handler(event({ sub: 'u1', evaluationId: 'e1', body: validBody }));
    assert.equal(res.statusCode, 400);
  });

  test('unexpected error → 500', async () => {
    deps.addReviewNote = async () => {
      throw new Error('boom');
    };
    const res = await handler(event({ sub: 'u1', evaluationId: 'e1', body: validBody }));
    assert.equal(res.statusCode, 500);
  });

  test('200 { evaluationId, note }; author from JWT, never the body', async () => {
    let seenActor: string | undefined;
    deps.addReviewNote = async (evaluationId, ctx, input) => {
      seenActor = ctx.actor;
      return {
        evaluationId,
        note: { note: input.note, author: ctx.actor, at: '2024-01-01T00:00:00.000Z' },
      };
    };

    const res = await handler(event({ sub: 'jwt-sub', evaluationId: 'e1', body: validBody }));
    assert.equal(res.statusCode, 200);
    const parsed = JSON.parse(res.body);
    assert.equal(parsed.evaluationId, 'e1');
    assert.equal(parsed.note.note, 'Confirmed with the AO.');
    assert.equal(parsed.note.author, 'jwt-sub');
    assert.equal(seenActor, 'jwt-sub');
  });
});
