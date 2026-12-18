/**
 * #137 handler-seam tests: start-evaluation (S1), create-policy (S4), and the
 * process-evaluation worker guard. Uses each handler's exported `deps` seam
 * (!22 convention: no module mocking). Requires !22's esbuild test pass to
 * execute (see MR).
 */
import { test, describe, beforeEach } from 'node:test';
import assert from 'node:assert';
import type { APIGatewayProxyEvent } from 'aws-lambda';

import * as idem from './idempotency.js';

// Handlers read env at module load (start-evaluation THROWS if the process
// function name is unset), so set the env BEFORE importing them.
process.env.PROCESS_EVALUATION_FUNCTION ||= 'test-process-fn';
process.env.TABLE_NAME ||= 'test-table';
process.env.DOCUMENTS_BUCKET ||= 'test-bucket';

const { handler: startEval, deps: s1deps } = await import('../functions/start-evaluation/handler.js');
const { handler: createPolicy, deps: s4deps } = await import('../functions/create-policy/handler.js');
const { handler: processEval, deps: wdeps } = await import('../functions/process-evaluation/handler.js');

function authedEvent(body: unknown, headers: Record<string, string> = {}): APIGatewayProxyEvent {
  return {
    httpMethod: 'POST',
    path: '/x',
    headers,
    body: JSON.stringify(body),
    requestContext: {
      authorizer: {
        claims: {
          sub: 'user-a',
          'cognito:groups': '[forge-pace-admin]',
        },
      },
    },
  } as unknown as APIGatewayProxyEvent;
}

/** Snapshot/restore a deps object around each test. */
function snapshot<T extends object>(obj: T): () => void {
  const orig = { ...obj };
  return () => Object.assign(obj, orig);
}

// ---------------------------------------------------------------------
// S1: start-evaluation
// ---------------------------------------------------------------------
describe('S1 start-evaluation dispatcher (#137)', () => {
  let restore: () => void;
  let sent: unknown[];
  let claims: Array<{ pk: string }>;
  let confirms: string[];
  let releases: string[];

  beforeEach(() => {
    restore?.();
    restore = snapshot(s1deps);
    sent = []; claims = []; confirms = []; releases = [];
    s1deps.listPolicies = async () => [{ id: 'p1' } as never, { id: 'p2' } as never];
    s1deps.createEvaluation = async () => undefined;
    s1deps.lambdaClient = { send: async (c: unknown) => { sent.push(c); return {}; } } as never;
    s1deps.idem = {
      ...idem,
      tryClaim: async (_s: string, pk: string) => { claims.push({ pk }); return { outcome: 'claimed' as const }; },
      confirm: async (pk: string) => { confirms.push(pk); },
      release: async (pk: string) => { releases.push(pk); },
      readClaim: async () => ({ ok: true, item: null }),
    };
  });

  test('fresh request: claim -> createEvaluation -> invoke -> CONFIRM (AC11 ordering)', async () => {
    const resp = await startEval(authedEvent({ serviceName: 'EKS' }));
    assert.strictEqual(resp.statusCode, 202);
    assert.strictEqual(claims.length, 1);
    assert.match(claims[0].pk, /^IDEMP#start-evaluation#h#user-a#[0-9a-f]{64}$/);
    assert.strictEqual(sent.length, 1);
    assert.deepStrictEqual(confirms, [claims[0].pk]);
    assert.strictEqual(releases.length, 0);
  });

  test('duplicate replays stored body; ZERO dispatch; suppression emitted (AC5/AC8)', async () => {
    const stored = {
      responseBody: JSON.stringify({ evaluationId: 'orig', status: 'pending' }),
      statusCode: 299, // deliberately NOT 202: proves the STORED code is used
      resultId: 'orig',
      payloadFingerprint: idem.fingerprint(idem.canonicalPayload({ serviceName: 'EKS', policyIds: ['p1', 'p2'] })),
    };
    let suppressions = 0;
    s1deps.idem = {
      ...s1deps.idem,
      tryClaim: async () => ({ outcome: 'duplicate' as const }),
      readClaim: async () => ({ ok: true, item: stored }),
      emitSuppression: () => { suppressions += 1; },
    };
    const resp = await startEval(authedEvent({ serviceName: 'EKS' }));
    assert.strictEqual(resp.statusCode, 299);
    assert.strictEqual(resp.body, stored.responseBody);
    assert.strictEqual((resp.headers as Record<string, string>)['X-Idempotent-Replay'], 'true');
    assert.strictEqual(sent.length, 0);      // the load-bearing assertion
    assert.strictEqual(suppressions, 1);     // AC8
  });

  test('fingerprint mismatch -> 422, never replays, never dispatches (AC10)', async () => {
    s1deps.idem = {
      ...s1deps.idem,
      tryClaim: async () => ({ outcome: 'duplicate' as const }),
      readClaim: async () => ({ ok: true, item: { responseBody: '{}', payloadFingerprint: 'different' } }),
    };
    const resp = await startEval(authedEvent({ serviceName: 'EKS' }, { 'idempotency-key': 'k1' }));
    assert.strictEqual(resp.statusCode, 422);
    assert.strictEqual(sent.length, 0);
  });

  test('claim row absent after duplicate -> 503, no dispatch', async () => {
    s1deps.idem = {
      ...s1deps.idem,
      tryClaim: async () => ({ outcome: 'duplicate' as const }),
      readClaim: async () => ({ ok: true, item: null }),
    };
    const resp = await startEval(authedEvent({ serviceName: 'EKS' }));
    assert.strictEqual(resp.statusCode, 503);
    assert.strictEqual(sent.length, 0);
  });

  test('claim READ failure -> 503, no unguarded dispatch', async () => {
    s1deps.idem = {
      ...s1deps.idem,
      tryClaim: async () => ({ outcome: 'duplicate' as const }),
      readClaim: async () => ({ ok: false, item: null }),
    };
    const resp = await startEval(authedEvent({ serviceName: 'EKS' }));
    assert.strictEqual(resp.statusCode, 503);
    assert.strictEqual(sent.length, 0);
  });

  test('invoke throws (issued zone) -> NOT released, NOT confirmed (AC11 i)', async () => {
    s1deps.lambdaClient = { send: async () => { throw new Error('lambda down'); } } as never;
    const resp = await startEval(authedEvent({ serviceName: 'EKS' }));
    // the handler's outer catch turns this into a 500 today
    assert.strictEqual(resp.statusCode, 500);
    assert.strictEqual(releases.length, 0);
    assert.strictEqual(confirms.length, 0);
  });

  test('createEvaluation throws (issued zone, S1 interstitial) -> NOT released (AC11 vi)', async () => {
    s1deps.createEvaluation = async () => { throw new Error('ddb down'); };
    const resp = await startEval(authedEvent({ serviceName: 'EKS' }));
    assert.strictEqual(resp.statusCode, 500);
    assert.strictEqual(releases.length, 0);
    assert.strictEqual(confirms.length, 0);
  });

  test('invalid explicit key -> 400, never echoes, never claims (D2)', async () => {
    const resp = await startEval(authedEvent({ serviceName: 'EKS' }, { 'idempotency-key': 'bad key!' }));
    assert.strictEqual(resp.statusCode, 400);
    assert.ok(!resp.body.includes('bad key!'));
    assert.strictEqual(claims.length, 0);
  });
});

// ---------------------------------------------------------------------
// S4: create-policy
// ---------------------------------------------------------------------
describe('S4 create-policy dispatcher (#137, synchronous confirm)', () => {
  let restore: () => void;
  let puts: unknown[];
  let confirms: string[];
  let releases: string[];

  const body = { name: 'p', s3Key: 'policies/user-uploaded/user-a/3f2b8c1e-5a4d-4e6f-9b0a-1c2d3e4f5a6b.md', frameworkType: 'nist-800-171', version: '1', tags: [], fileSize: 10 };

  beforeEach(() => {
    restore?.();
    restore = snapshot(s4deps);
    puts = []; confirms = []; releases = [];
    s4deps.docClient = { send: async (c: unknown) => { puts.push(c); return {}; } };
    s4deps.idem = {
      ...idem,
      tryClaim: async () => ({ outcome: 'claimed' as const }),
      confirm: async (pk: string) => { confirms.push(pk); },
      release: async (pk: string) => { releases.push(pk); },
      readClaim: async () => ({ ok: true, item: null }),
    };
  });

  test('success: claim -> put -> CONFIRM at the synchronous confirm point (AC11 ii)', async () => {
    const resp = await createPolicy(authedEvent(body));
    assert.strictEqual(resp.statusCode, 201);
    assert.strictEqual(puts.length, 1);
    assert.strictEqual(confirms.length, 1);
    assert.strictEqual(releases.length, 0);
  });

  test('replay is byte-identical incl. hoisted timestamps (AC5/AC8)', async () => {
    let suppressions = 0;
    const storedBody = JSON.stringify({ id: 'orig', uploadDate: '2026-01-01T00:00:00.000Z' });
    s4deps.idem = {
      ...s4deps.idem,
      tryClaim: async () => ({ outcome: 'duplicate' as const }),
      readClaim: async () => ({
        ok: true,
        item: {
          responseBody: storedBody, statusCode: 201, resultId: 'orig',
          payloadFingerprint: idem.fingerprint(idem.canonicalPayload({
            name: body.name, s3Key: body.s3Key, frameworkType: body.frameworkType,
            version: body.version, tags: [], fileSize: body.fileSize,
          })),
        },
      }),
      emitSuppression: () => { suppressions += 1; },
    };
    const resp = await createPolicy(authedEvent(body));
    assert.strictEqual(resp.statusCode, 201);
    assert.strictEqual(resp.body, storedBody);       // byte-identical
    assert.strictEqual(puts.length, 0);              // zero writes
    assert.strictEqual(suppressions, 1);             // AC8 at S4
  });

  test('fingerprint mismatch -> 422 at S4, never replays, never writes (AC10)', async () => {
    s4deps.idem = {
      ...s4deps.idem,
      tryClaim: async () => ({ outcome: 'duplicate' as const }),
      readClaim: async () => ({ ok: true, item: { responseBody: '{}', payloadFingerprint: 'different' } }),
    };
    const resp = await createPolicy(authedEvent(body, { 'idempotency-key': 'k9' }));
    assert.strictEqual(resp.statusCode, 422);
    assert.strictEqual(puts.length, 0);
  });

  test('put throws (issued zone) -> NOT released, NOT confirmed (AC11 iv)', async () => {
    s4deps.docClient = { send: async () => { throw new Error('ddb down'); } };
    const resp = await createPolicy(authedEvent(body));
    assert.strictEqual(resp.statusCode, 500);
    assert.strictEqual(releases.length, 0);
    assert.strictEqual(confirms.length, 0);
  });
});

// ---------------------------------------------------------------------
// S1 worker: process-evaluation tail-preserving guard
// ---------------------------------------------------------------------
// As of pace-review-and-adjudication task 1.3 the assessment worker no
// longer publishes — publication moved behind human approval (task 10) —
// so the old "tail-preserving" guard (re-run publish on a duplicate
// delivery of a terminal 'complete') is gone. A duplicate delivery of an
// already-assessed evaluation ('pending_review', legacy 'complete', or
// 'failed') is now a clean no-op: zero Bedrock, zero writes, NO publish.
describe('S1 worker guard (#137 L8a, clean no-op, lowercase literals)', () => {
  let restore: () => void;
  let bedrockCalls: number;
  let statusWrites: number;
  let audits: number;

  const event = { evaluationId: 'e1', userId: 'u', serviceName: 'EKS', policyIds: ['p1'] };

  beforeEach(() => {
    restore?.();
    restore = snapshot(wdeps);
    bedrockCalls = 0; statusWrites = 0; audits = 0;
    wdeps.getEvaluationStatus = (async () => ({ status: 'pending_review' })) as never;
    wdeps.recordAuditEntry = (async () => { audits += 1; }) as never;
    wdeps.invokeStructuredAnalysis = (async () => { bedrockCalls += 1; return { gaps: [], strengths: [] }; }) as never;
    wdeps.updateEvaluationStatus = (async () => { statusWrites += 1; }) as never;
    wdeps.saveEvaluationResults = (async () => { statusWrites += 1; }) as never;
    wdeps.listPolicies = (async () => []) as never;
  });

  test("terminal 'pending_review': zero Bedrock, zero writes, NO publish, suppression logged (AC8)", async () => {
    let suppressions = 0;
    (wdeps as { logSuppression: (r: Record<string, unknown>) => void }).logSuppression =
      (r) => { suppressions += 1; assert.strictEqual(r.keyFingerprint, null); };
    await processEval(event as never);
    assert.strictEqual(bedrockCalls, 0);
    assert.strictEqual(statusWrites, 0);
    assert.strictEqual(audits, 0);       // no tail: nothing re-run
    assert.strictEqual(suppressions, 1); // AC8 at the S1 worker
  });

  test("legacy terminal 'complete': zero Bedrock, zero writes, NO publish tail (back-compat)", async () => {
    let suppressions = 0;
    (wdeps as { logSuppression: (r: Record<string, unknown>) => void }).logSuppression =
      () => { suppressions += 1; };
    wdeps.getEvaluationStatus = (async () => ({ status: 'complete' })) as never;
    await processEval(event as never);
    assert.strictEqual(bedrockCalls, 0);
    assert.strictEqual(statusWrites, 0);
    assert.strictEqual(audits, 0);
    assert.strictEqual(suppressions, 1);
  });

  test("terminal 'failed': zero Bedrock, zero writes, no tail", async () => {
    wdeps.getEvaluationStatus = (async () => ({ status: 'failed' })) as never;
    await processEval(event as never);
    assert.strictEqual(bedrockCalls, 0);
    assert.strictEqual(statusWrites, 0);
    assert.strictEqual(audits, 0);
  });

  test("UPPERCASE 'COMPLETE' does NOT suppress - PACE literals are lowercase (AC4 mutation target)", async () => {
    wdeps.getEvaluationStatus = (async () => ({ status: 'COMPLETE' })) as never;
    await processEval(event as never);
    // guard must not match; the run proceeds (and fails later on empty
    // policies, writing 'failed' - i.e. statusWrites > 0 proves it proceeded)
    assert.ok(statusWrites > 0);
  });

  test('guard read failure fails closed before work begins', async () => {
    wdeps.getEvaluationStatus = (async () => { throw new Error('ddb down'); }) as never;
    await assert.rejects(() => processEval(event as never), /ddb down/);
    assert.strictEqual(statusWrites, 0);
  });

  test('non-terminal status proceeds normally', async () => {
    wdeps.getEvaluationStatus = (async () => ({ status: 'processing' })) as never;
    await processEval(event as never);
    assert.ok(statusWrites > 0);
  });
});


test('reviewer-only identity cannot start an evaluation', async () => {
  const event = authedEvent({ serviceName: 'EKS' });
  const claims = event.requestContext.authorizer?.claims as Record<string, unknown>;
  claims['cognito:groups'] = '[forge-pace-reviewer]';
  const response = await startEval(event);
  assert.strictEqual(response.statusCode, 403);
});
