/**
 * approve-evaluation handler tests (pace-review-and-adjudication task 7.1;
 * async-split fix #SPLIT).
 *
 * Covers auth (401), path validation (400), the gate-error → HTTP-status
 * mapping, the async-split success shape (202 + a fire-and-forget 'Event'
 * invoke of the process-approval worker with the JWT-derived payload), and the
 * dispatch-failure mapping (500). The action-layer gate and the Lambda client
 * are stubbed via the handler's `deps` seam (!22 — no module mocking); the gate
 * LOGIC is tested in approval.test.ts. The actor is always the verified JWT
 * sub — a body approver is never read, and the worker payload carries only the
 * verified actor/groups.
 *
 * Runs OFFLINE. approve-evaluation/handler transitively imports
 * process-evaluation/handler (which throws at module load without
 * DOCUMENTS_BUCKET), and the handler requires PROCESS_APPROVAL_FUNCTION at
 * module load, so env is set before the dynamic import.
 */
import { test, describe, beforeEach } from 'node:test';
import assert from 'node:assert/strict';

process.env.DOCUMENTS_BUCKET ||= 'test-bucket';
process.env.AWS_REGION ||= 'us-east-1';
process.env.PROCESS_APPROVAL_FUNCTION ||= 'Forge-Pace-ProcessApproval';

const approval = await import('../../lib/approval.js');
const {
  EvaluationNotFoundError,
  UndispositionedFindingsError,
  UnresolvedFollowUpError,
  MissingJustificationError,
  SeparationOfDutiesError,
  NotReviewerError,
} = approval;
const { REVIEWER_GROUP } = await import('../../lib/auth-claims.js');

const { handler, deps } = await import('./handler.js');

function snapshot<T extends object>(obj: T): () => void {
  const orig = { ...obj };
  return () => Object.assign(obj, orig);
}

/** A gate-success stub: records the approver and lands at in_review. */
function gateOk() {
  return async (evaluationId: string, ctx: { actor: string }) => ({
    evaluationId,
    reviewStatus: 'in_review' as const,
    approver: ctx.actor,
    approvedAt: '2024-01-01T00:00:00.000Z',
  });
}

/** Build an APIGW v2-shaped event with JWT claims + path param. */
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
    path: '/api/pace/evaluations/e1/approve',
    headers: { origin: 'http://localhost' },
    pathParameters:
      over.evaluationId !== undefined
        ? { evaluationId: over.evaluationId }
        : {},
    body: over.body,
    requestContext: { authorizer: { jwt: { claims } } },
  };
}

describe('approve-evaluation handler — auth + params', () => {
  let restore: () => void;
  beforeEach(() => {
    restore = snapshot(deps);
    return () => restore();
  });

  test('401 when JWT has no sub', async () => {
    const res = await handler(event({ sub: undefined, evaluationId: 'e1' }));
    assert.equal(res.statusCode, 401);
  });

  test('403 when the caller is not a reviewer (task 11, Req 10.1/10.2)', async () => {
    // A PACE runner (admin only) cannot approve — the reviewer group is
    // required. The action layer is never even reached.
    let reached = false;
    deps.approveEvaluation = (async () => {
      reached = true;
      throw new Error('should not be called');
    }) as any;
    const res = await handler(
      event({ sub: 'u1', evaluationId: 'e1', groups: ['forge-pace-admin'] })
    );
    assert.equal(res.statusCode, 403);
    assert.equal(reached, false);
  });

  test('400 when evaluationId path param is missing', async () => {
    const res = await handler(event({ sub: 'u1', evaluationId: undefined }));
    assert.equal(res.statusCode, 400);
  });
});

describe('approve-evaluation handler — gate → status mapping (no worker invoke)', () => {
  let restore: () => void;
  beforeEach(() => {
    restore = snapshot(deps);
    return () => restore();
  });

  const cases: Array<[Error, number]> = [
    [new EvaluationNotFoundError('e1'), 404],
    [new UndispositionedFindingsError(['f1']), 409],
    [new UnresolvedFollowUpError(), 409],
    [new MissingJustificationError(['f1']), 400],
    [new SeparationOfDutiesError('u1'), 403],
    [new NotReviewerError('u1'), 403],
  ];

  for (const [error, status] of cases) {
    test(`${error.name} → ${status}, worker NOT invoked`, async () => {
      let invoked = false;
      deps.approveEvaluation = (async () => {
        throw error;
      }) as any;
      deps.lambdaClient = {
        send: async () => {
          invoked = true;
          return {};
        },
      } as any;
      const res = await handler(event({ sub: 'u1', evaluationId: 'e1' }));
      assert.equal(res.statusCode, status);
      // A bad approve fails BEFORE the async dispatch — the worker is never hit.
      assert.equal(invoked, false);
    });
  }

  test('unexpected error → 500', async () => {
    deps.approveEvaluation = (async () => {
      throw new Error('unexpected');
    }) as any;
    const res = await handler(event({ sub: 'u1', evaluationId: 'e1' }));
    assert.equal(res.statusCode, 500);
  });
});

describe('approve-evaluation handler — success (202 + async worker invoke)', () => {
  let restore: () => void;
  beforeEach(() => {
    restore = snapshot(deps);
    return () => restore();
  });

  test('202 approving; worker receives only the evaluation id', async () => {
    let seenActor: string | undefined;
    deps.approveEvaluation = (async (evaluationId: string, ctx: { actor: string }) => {
      seenActor = ctx.actor;
      return {
        evaluationId,
        reviewStatus: 'in_review' as const,
        approver: ctx.actor,
        approvedAt: '2024-01-01T00:00:00.000Z',
      };
    }) as any;

    let sentCommand: any;
    deps.lambdaClient = {
      send: async (cmd: any) => {
        sentCommand = cmd;
        return {};
      },
    } as any;

    // A body that tries to smuggle an approver is ignored — actor is the JWT sub.
    const res = await handler(
      event({
        sub: 'jwt-approver',
        evaluationId: 'e1',
        groups: [REVIEWER_GROUP, 'forge-pace-admin'],
        body: JSON.stringify({ approver: 'attacker' }),
      })
    );

    assert.equal(res.statusCode, 202);
    const parsed = JSON.parse(res.body);
    assert.equal(parsed.evaluationId, 'e1');
    assert.equal(parsed.reviewStatus, 'approving');
    assert.equal(parsed.approver, 'jwt-approver');
    // The action layer only ever saw the JWT sub, never the body value.
    assert.equal(seenActor, 'jwt-approver');

    // The worker receives no caller-controlled identity. It reloads the
    // persisted approver written by the gated action.
    const input = sentCommand.input;
    assert.equal(input.InvocationType, 'Event');
    assert.equal(input.FunctionName, 'Forge-Pace-ProcessApproval');
    const payload = JSON.parse(Buffer.from(input.Payload).toString());
    assert.deepEqual(payload, { evaluationId: 'e1' });
  });

  test('500 when the async worker dispatch fails (approval already recorded)', async () => {
    deps.approveEvaluation = gateOk() as any;
    deps.lambdaClient = {
      send: async () => {
        throw new Error('Lambda invoke failed');
      },
    } as any;
    const res = await handler(event({ sub: 'jwt-approver', evaluationId: 'e1' }));
    assert.equal(res.statusCode, 500);
  });
});
