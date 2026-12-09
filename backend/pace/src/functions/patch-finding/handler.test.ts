/**
 * Tests for the PATCH /evaluations/{id}/findings/{findingId} handler
 * (pace-review-and-adjudication task 5.2, Requirements 5.1 / 5.2 / 5.6).
 *
 * Offline via the `deps` seam (`!22` convention): the handler's dynamo/verb
 * dependencies are overwritten with in-memory stubs, no AWS call.
 */

import { test } from 'node:test';
import assert from 'node:assert/strict';
import type { APIGatewayProxyEvent } from 'aws-lambda';
import type { AnalysisOutput, Disposition } from '../../lib/analysis-schema.js';
import { deriveFindingId } from '../../lib/finding-id.js';
import { REVIEWER_GROUP } from '../../lib/auth-claims.js';
import { handler, deps } from './handler.js';

const FINDING = (() => {
  const f = {
    dimension: 'Access Control',
    finding: 'MFA is not enforced for privileged accounts in this environment.',
    policyCitation: 'AC-2',
    framework: 'NIST 800-171',
    severity: 'high' as const,
    isMitigatable: true,
  };
  return { ...f, findingId: deriveFindingId(f) };
})();

function results(): AnalysisOutput {
  return {
    frameworkVerdicts: [],
    gaps: [FINDING],
    strengths: [],
    costOptimizations: [],
    roiAnalysis: {
      remediationCost: '',
      riskReduction: '',
      productivityGains: '',
      timeToValue: '',
    },
    frameworkOverlap: [],
  };
}

function makeEvent(opts: {
  sub?: string;
  evaluationId?: string;
  findingId?: string;
  body?: unknown;
  // Defaults to the reviewer group so an authenticated caller is authorized;
  // override to a non-reviewer set to exercise the 403 gate.
  groups?: string[];
}): APIGatewayProxyEvent {
  return {
    httpMethod: 'PATCH',
    path: '/api/pace/evaluations/eval-1/findings/f-1',
    headers: { origin: 'http://localhost:5173' },
    pathParameters: {
      evaluationId: opts.evaluationId ?? 'eval-1',
      findingId: opts.findingId ?? FINDING.findingId,
    },
    body: opts.body === undefined ? null : JSON.stringify(opts.body),
    requestContext: {
      authorizer:
        opts.sub === undefined
          ? undefined
          : {
              jwt: {
                claims: {
                  sub: opts.sub,
                  'cognito:groups': opts.groups ?? [REVIEWER_GROUP],
                },
              },
            },
    },
  } as unknown as APIGatewayProxyEvent;
}

function stubHappyDeps() {
  const captured = {
    acceptActor: undefined as string | undefined,
    dismissJustification: undefined as string | undefined,
    dismissActor: undefined as string | undefined,
    editActor: undefined as string | undefined,
    naJustification: undefined as string | undefined,
    naActor: undefined as string | undefined,
    riskJustification: undefined as string | undefined,
    riskActor: undefined as string | undefined,
    riskOpts: undefined as
      | { authorityRef: string; expiry: string }
      | undefined,
    ccJustification: undefined as string | undefined,
    ccActor: undefined as string | undefined,
    flagActor: undefined as string | undefined,
    flagOpts: undefined as { justification?: string } | undefined,
    unflagActor: undefined as string | undefined,
  };
  deps.getEvaluationResults = async () => results();
  deps.acceptFinding = async (_e, _f, ctx) => {
    captured.acceptActor = ctx.actor;
    return {
      state: 'open',
      decidedBy: ctx.actor,
      decidedAt: 'now',
      followUp: false,
      editedFromOriginal: false,
    } as Disposition;
  };
  deps.dismissFinding = async (_e, _f, justification, ctx) => {
    captured.dismissJustification = justification;
    captured.dismissActor = ctx.actor;
    return {
      state: 'dismissed',
      justification,
      decidedBy: ctx.actor,
      decidedAt: 'now',
      followUp: false,
      editedFromOriginal: false,
    } as Disposition;
  };
  deps.applyFindingEdit = async (_e, findingId, _edit, ctx) => {
    captured.editActor = ctx.actor;
    return {
      findingId,
      editedFindingId: findingId,
      disposition: {
        state: 'open',
        decidedBy: ctx.actor,
        decidedAt: 'now',
        followUp: false,
        editedFromOriginal: true,
      } as Disposition,
    };
  };
  deps.markNotApplicable = async (_e, _f, justification, ctx) => {
    captured.naJustification = justification;
    captured.naActor = ctx.actor;
    return {
      state: 'not_applicable',
      justification,
      decidedBy: ctx.actor,
      decidedAt: 'now',
      followUp: false,
      editedFromOriginal: false,
    } as Disposition;
  };
  deps.acceptRisk = async (_e, _f, justification, ctx, opts) => {
    captured.riskJustification = justification;
    captured.riskActor = ctx.actor;
    captured.riskOpts = opts;
    return {
      state: 'risk_accepted',
      justification,
      authorityRef: opts.authorityRef,
      expiry: opts.expiry,
      decidedBy: ctx.actor,
      decidedAt: 'now',
      followUp: false,
      editedFromOriginal: false,
    } as Disposition;
  };
  deps.markCompensatingControl = async (_e, _f, justification, ctx) => {
    captured.ccJustification = justification;
    captured.ccActor = ctx.actor;
    return {
      state: 'compensating_control',
      justification,
      decidedBy: ctx.actor,
      decidedAt: 'now',
      followUp: false,
      editedFromOriginal: false,
    } as Disposition;
  };
  deps.flagFinding = async (_e, _f, ctx, opts) => {
    captured.flagActor = ctx.actor;
    captured.flagOpts = opts;
    return {
      state: 'open',
      justification: opts?.justification,
      decidedBy: ctx.actor,
      decidedAt: 'now',
      followUp: true,
      editedFromOriginal: false,
    } as Disposition;
  };
  deps.unflagFinding = async (_e, _f, ctx) => {
    captured.unflagActor = ctx.actor;
    return {
      state: 'open',
      decidedBy: ctx.actor,
      decidedAt: 'now',
      followUp: false,
      editedFromOriginal: false,
    } as Disposition;
  };
  return captured;
}

// --- AuthN -----------------------------------------------------------------

test('401 when no JWT user', async () => {
  stubHappyDeps();
  const res = await handler(makeEvent({ body: { action: 'accept' } }));
  assert.equal(res.statusCode, 401);
});

test('403 when the caller is not a reviewer (task 11, Req 10.1/10.3)', async () => {
  const captured = stubHappyDeps();
  const res = await handler(
    makeEvent({ sub: 'u1', groups: ['forge-pace-admin'], body: { action: 'accept' } })
  );
  assert.equal(res.statusCode, 403);
  // the action was never performed
  assert.equal(captured.acceptActor, undefined);
});

// --- Path params -----------------------------------------------------------

test('400 when findingId path param is missing', async () => {
  stubHappyDeps();
  const event = makeEvent({ sub: 'u1', body: { action: 'accept' } });
  (event.pathParameters as Record<string, string | undefined>).findingId = undefined;
  const res = await handler(event);
  assert.equal(res.statusCode, 400);
});

test('400 when evaluationId path param is missing', async () => {
  stubHappyDeps();
  const event = makeEvent({ sub: 'u1', body: { action: 'accept' } });
  (event.pathParameters as Record<string, string | undefined>).evaluationId = undefined;
  (event.pathParameters as Record<string, string | undefined>).id = undefined;
  const res = await handler(event);
  assert.equal(res.statusCode, 400);
});

// --- Body validation -------------------------------------------------------

test('400 on an invalid/unknown action', async () => {
  stubHappyDeps();
  const res = await handler(
    makeEvent({ sub: 'u1', body: { action: 'frobnicate' } })
  );
  assert.equal(res.statusCode, 400);
});

test('400 on dismiss without justification', async () => {
  stubHappyDeps();
  const res = await handler(makeEvent({ sub: 'u1', body: { action: 'dismiss' } }));
  assert.equal(res.statusCode, 400);
});

test('400 on dismiss with an empty justification', async () => {
  stubHappyDeps();
  const res = await handler(
    makeEvent({ sub: 'u1', body: { action: 'dismiss', justification: '   ' } })
  );
  assert.equal(res.statusCode, 400);
});

test('400 on a missing body', async () => {
  stubHappyDeps();
  const res = await handler(makeEvent({ sub: 'u1' }));
  assert.equal(res.statusCode, 400);
});

test('400 on an edit with no fields', async () => {
  stubHappyDeps();
  const res = await handler(
    makeEvent({ sub: 'u1', body: { action: 'edit', edit: {} } })
  );
  assert.equal(res.statusCode, 400);
});

// --- 404 -------------------------------------------------------------------

test('404 when the evaluation has no results', async () => {
  stubHappyDeps();
  deps.getEvaluationResults = async () => null;
  const res = await handler(makeEvent({ sub: 'u1', body: { action: 'accept' } }));
  assert.equal(res.statusCode, 404);
});

test('404 when the finding id is unknown', async () => {
  stubHappyDeps();
  const res = await handler(
    makeEvent({ sub: 'u1', findingId: 'unknown-id', body: { action: 'accept' } })
  );
  assert.equal(res.statusCode, 404);
});

// --- Happy paths -----------------------------------------------------------

test('200 accept, decidedBy sourced from the JWT', async () => {
  const captured = stubHappyDeps();
  const res = await handler(
    makeEvent({ sub: 'jwt-user-1', body: { action: 'accept' } })
  );
  assert.equal(res.statusCode, 200);
  assert.equal(captured.acceptActor, 'jwt-user-1');
  const body = JSON.parse(res.body);
  assert.equal(body.disposition.state, 'open');
  assert.equal(body.disposition.decidedBy, 'jwt-user-1');
});

test('200 dismiss with justification, actor from the JWT', async () => {
  const captured = stubHappyDeps();
  const res = await handler(
    makeEvent({
      sub: 'jwt-user-2',
      body: { action: 'dismiss', justification: 'Hallucinated finding.' },
    })
  );
  assert.equal(res.statusCode, 200);
  assert.equal(captured.dismissJustification, 'Hallucinated finding.');
  assert.equal(captured.dismissActor, 'jwt-user-2');
});

test('200 edit, actor from the JWT', async () => {
  const captured = stubHappyDeps();
  const res = await handler(
    makeEvent({
      sub: 'jwt-user-3',
      body: {
        action: 'edit',
        edit: { severity: 'critical' },
      },
    })
  );
  assert.equal(res.statusCode, 200);
  assert.equal(captured.editActor, 'jwt-user-3');
});

// --- The trust invariant: a client-supplied decidedBy is IGNORED -----------

test('a client-supplied decidedBy in the body is IGNORED (rejected by strict schema)', async () => {
  const captured = stubHappyDeps();
  // `decidedBy` is not a modeled field; .strict() rejects it → 400, so the
  // client can never smuggle an actor through the body.
  const res = await handler(
    makeEvent({
      sub: 'real-jwt-user',
      body: { action: 'accept', decidedBy: 'attacker' },
    })
  );
  assert.equal(res.statusCode, 400);
  // the verb was never called with the forged actor
  assert.equal(captured.acceptActor, undefined);
});

test('actor always comes from the JWT even when the body carries other fields', async () => {
  const captured = stubHappyDeps();
  // A well-formed edit; the actor must still be the JWT sub, not anything
  // derivable from the body.
  const res = await handler(
    makeEvent({
      sub: 'the-real-actor',
      body: { action: 'edit', edit: { finding: 'Corrected wording for the gap.' } },
    })
  );
  assert.equal(res.statusCode, 200);
  assert.equal(captured.editActor, 'the-real-actor');
});

test('a client-supplied decidedBy on a risk_accepted body is rejected by strict schema', async () => {
  const captured = stubHappyDeps();
  const res = await handler(
    makeEvent({
      sub: 'real-jwt-user',
      body: {
        action: 'risk_accepted',
        justification: 'Accepted risk.',
        authorityRef: 'AO-MEMO-TEST',
        expiry: '2099-12-31',
        decidedBy: 'attacker',
      },
    })
  );
  assert.equal(res.statusCode, 400);
  assert.equal(captured.riskActor, undefined);
});

// --- task 5.3: not_applicable / risk_accepted / compensating_control -------

test('200 not_applicable with justification, actor from the JWT', async () => {
  const captured = stubHappyDeps();
  const res = await handler(
    makeEvent({
      sub: 'jwt-na',
      body: { action: 'not_applicable', justification: 'No internet egress here.' },
    })
  );
  assert.equal(res.statusCode, 200);
  assert.equal(captured.naJustification, 'No internet egress here.');
  assert.equal(captured.naActor, 'jwt-na');
  const body = JSON.parse(res.body);
  assert.equal(body.disposition.state, 'not_applicable');
  assert.equal(body.disposition.decidedBy, 'jwt-na');
});

test('400 on not_applicable without / with blank justification', async () => {
  stubHappyDeps();
  const missing = await handler(
    makeEvent({ sub: 'u1', body: { action: 'not_applicable' } })
  );
  assert.equal(missing.statusCode, 400);
  const blank = await handler(
    makeEvent({ sub: 'u1', body: { action: 'not_applicable', justification: '   ' } })
  );
  assert.equal(blank.statusCode, 400);
});

test('200 risk_accepted requires evidence and uses the JWT actor', async () => {
  const captured = stubHappyDeps();
  const res = await handler(
    makeEvent({
      sub: 'jwt-risk',
      body: {
        action: 'risk_accepted',
        justification: 'Residual risk accepted.',
        authorityRef: 'AO-MEMO-TEST',
        expiry: '2099-12-31',
      },
    })
  );
  assert.equal(res.statusCode, 200);
  assert.equal(captured.riskJustification, 'Residual risk accepted.');
  assert.equal(captured.riskActor, 'jwt-risk');
  assert.deepEqual(captured.riskOpts, {
    authorityRef: 'AO-MEMO-TEST',
    expiry: '2099-12-31',
  });
  const body = JSON.parse(res.body);
  assert.equal(body.disposition.state, 'risk_accepted');
});

test('200 risk_accepted persists authorityRef + expiry when supplied', async () => {
  const captured = stubHappyDeps();
  const res = await handler(
    makeEvent({
      sub: 'jwt-risk-2',
      body: {
        action: 'risk_accepted',
        justification: 'Accepted per AO memo.',
        authorityRef: 'AO-MEMO-2025-014',
        expiry: '2099-12-31',
      },
    })
  );
  assert.equal(res.statusCode, 200);
  assert.equal(captured.riskOpts?.authorityRef, 'AO-MEMO-2025-014');
  assert.equal(captured.riskOpts?.expiry, '2099-12-31');
  const body = JSON.parse(res.body);
  assert.equal(body.disposition.authorityRef, 'AO-MEMO-2025-014');
  assert.equal(body.disposition.expiry, '2099-12-31');
});

test('400 when accepted-risk evidence is missing, invalid, or expired', async () => {
  stubHappyDeps();
  for (const body of [
    { action: 'risk_accepted' },
    { action: 'risk_accepted', justification: 'ok' },
    {
      action: 'risk_accepted',
      justification: 'ok',
      authorityRef: 'AO-MEMO-TEST',
      expiry: 'not-a-date',
    },
    {
      action: 'risk_accepted',
      justification: 'ok',
      authorityRef: 'AO-MEMO-TEST',
      expiry: '2020-01-01',
    },
  ]) {
    const res = await handler(makeEvent({ sub: 'u1', body }));
    assert.equal(res.statusCode, 400);
  }
});

test('200 compensating_control with control description, actor from the JWT', async () => {
  const captured = stubHappyDeps();
  const res = await handler(
    makeEvent({
      sub: 'jwt-cc',
      body: {
        action: 'compensating_control',
        justification: 'Covered by WAF + quarterly review.',
      },
    })
  );
  assert.equal(res.statusCode, 200);
  assert.equal(captured.ccJustification, 'Covered by WAF + quarterly review.');
  assert.equal(captured.ccActor, 'jwt-cc');
  const body = JSON.parse(res.body);
  assert.equal(body.disposition.state, 'compensating_control');
});

test('400 on compensating_control without / with blank justification', async () => {
  stubHappyDeps();
  const missing = await handler(
    makeEvent({ sub: 'u1', body: { action: 'compensating_control' } })
  );
  assert.equal(missing.statusCode, 400);
  const blank = await handler(
    makeEvent({
      sub: 'u1',
      body: { action: 'compensating_control', justification: '  ' },
    })
  );
  assert.equal(blank.statusCode, 400);
});

// --- task 5.4: flag / unflag -----------------------------------------------

test('200 flag without a note, actor from the JWT, disposition stays open', async () => {
  const captured = stubHappyDeps();
  const res = await handler(
    makeEvent({ sub: 'jwt-flag', body: { action: 'flag' } })
  );
  assert.equal(res.statusCode, 200);
  assert.equal(captured.flagActor, 'jwt-flag');
  // no note supplied → opts undefined
  assert.equal(captured.flagOpts, undefined);
  const body = JSON.parse(res.body);
  // a flag stays open (still counted) and raises followUp
  assert.equal(body.disposition.state, 'open');
  assert.equal(body.disposition.followUp, true);
  assert.equal(body.disposition.decidedBy, 'jwt-flag');
});

test('200 flag WITH an optional note, note passed through', async () => {
  const captured = stubHappyDeps();
  const res = await handler(
    makeEvent({
      sub: 'jwt-flag-2',
      body: { action: 'flag', justification: 'Confirm scope with data owner.' },
    })
  );
  assert.equal(res.statusCode, 200);
  assert.equal(captured.flagOpts?.justification, 'Confirm scope with data owner.');
  const body = JSON.parse(res.body);
  assert.equal(body.disposition.justification, 'Confirm scope with data owner.');
});

test('200 unflag, actor from the JWT, clears the flag', async () => {
  const captured = stubHappyDeps();
  const res = await handler(
    makeEvent({ sub: 'jwt-unflag', body: { action: 'unflag' } })
  );
  assert.equal(res.statusCode, 200);
  assert.equal(captured.unflagActor, 'jwt-unflag');
  const body = JSON.parse(res.body);
  assert.equal(body.disposition.followUp, false);
  assert.equal(body.disposition.state, 'open');
});

test('a client-supplied decidedBy on a flag body is rejected by strict schema', async () => {
  const captured = stubHappyDeps();
  const res = await handler(
    makeEvent({
      sub: 'real-jwt-user',
      body: { action: 'flag', decidedBy: 'attacker' },
    })
  );
  assert.equal(res.statusCode, 400);
  // the verb was never called with the forged actor
  assert.equal(captured.flagActor, undefined);
});

test('a client-supplied followUp on an unflag body is rejected by strict schema', async () => {
  const captured = stubHappyDeps();
  const res = await handler(
    makeEvent({
      sub: 'real-jwt-user',
      body: { action: 'unflag', followUp: true },
    })
  );
  assert.equal(res.statusCode, 400);
  assert.equal(captured.unflagActor, undefined);
});
