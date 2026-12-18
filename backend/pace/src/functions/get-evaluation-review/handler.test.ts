/**
 * Tests for the GET /evaluations/{id}/review handler
 * (pace-review-and-adjudication task 6, Requirements 8.2 / 8.3).
 *
 * Offline via the `deps` seam (`!22` convention): the handler's dynamo
 * dependencies are overwritten with in-memory stubs, no AWS call. Verifies the
 * 401/400/404 error shape and that 200 returns BOTH the raw and adjusted
 * matrices plus the working findings paired with their dispositions.
 */

import { test } from 'node:test';
import assert from 'node:assert/strict';
import type { APIGatewayProxyEvent } from 'aws-lambda';
import type { AnalysisOutput, Disposition } from '../../lib/analysis-schema.js';
import { deriveFindingId } from '../../lib/finding-id.js';
import { REVIEWER_GROUP } from '../../lib/auth-claims.js';
import { handler, deps } from './handler.js';

// --- fixtures --------------------------------------------------------------

const GAP_A = (() => {
  const f = {
    dimension: 'Access Control',
    finding: 'A legitimate hard stop under framework A.',
    policyCitation: 'A-1',
    framework: 'A',
    severity: 'high' as const,
    isMitigatable: false,
  };
  return { ...f, findingId: deriveFindingId(f) };
})();

const GAP_B = (() => {
  const f = {
    dimension: 'Encryption',
    finding: 'An incorrect gap under framework B to be dismissed.',
    policyCitation: 'B-1',
    framework: 'B',
    severity: 'high' as const,
    isMitigatable: true,
  };
  return { ...f, findingId: deriveFindingId(f) };
})();

const GAP_C = (() => {
  const f = {
    dimension: 'Logging',
    finding: 'An inapplicable gap under framework C.',
    policyCitation: 'C-1',
    framework: 'C',
    severity: 'critical' as const,
    isMitigatable: false,
  };
  return { ...f, findingId: deriveFindingId(f) };
})();

function analysisOutput(gaps: any[]): AnalysisOutput {
  return {
    frameworkVerdicts: [],
    gaps,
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

function disposition(state: Disposition['state']): Disposition {
  return {
    state,
    justification: state === 'open' ? undefined : 'because',
    decidedBy: 'reviewer-1',
    decidedAt: '2025-01-01T00:00:00.000Z',
    followUp: false,
    editedFromOriginal: false,
  };
}

function makeEvent(opts: {
  sub?: string;
  evaluationId?: string;
  // Defaults to the reviewer group so an authenticated caller is authorized;
  // override to a non-reviewer set to exercise the 403 gate.
  groups?: string[];
}): APIGatewayProxyEvent {
  return {
    httpMethod: 'GET',
    path: '/api/pace/evaluations/eval-1/review',
    headers: { origin: 'http://localhost:5173' },
    pathParameters: {
      evaluationId: opts.evaluationId ?? 'eval-1',
    },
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
  deps.getEvaluationStatus = async () =>
    ({
      status: 'complete',
      currentStage: '',
      serviceName: 'Amazon S3',
      createdAt: 'now',
      userId: 'runner-1',
      reviewStatus: 'in_review',
    }) as any;
  deps.getOriginalSnapshot = async () => analysisOutput([GAP_A, GAP_B, GAP_C]);
  deps.getEvaluationResults = async () => analysisOutput([GAP_A, GAP_B, GAP_C]);
  deps.listDispositions = async () => [
    { findingId: GAP_A.findingId, disposition: disposition('open') },
    { findingId: GAP_B.findingId, disposition: disposition('dismissed') },
    { findingId: GAP_C.findingId, disposition: disposition('not_applicable') },
  ];
  // `reviewStatus` is sourced from its dedicated reader, NOT getEvaluationStatus
  // (whose projection omits it). Stub it so the response carries a value.
  deps.getReviewStatus = async () => 'in_review';
}

// --- AuthN -----------------------------------------------------------------

test('401 when no JWT user', async () => {
  stubHappyDeps();
  const res = await handler(makeEvent({}));
  assert.equal(res.statusCode, 401);
});

test('403 when the caller is not a reviewer (task 11, Req 10.1/10.3)', async () => {
  stubHappyDeps();
  const res = await handler(makeEvent({ sub: 'u1', groups: ['forge-pace-admin'] }));
  assert.equal(res.statusCode, 403);
});

// --- Path params -----------------------------------------------------------

test('400 when evaluationId path param is missing', async () => {
  stubHappyDeps();
  const event = makeEvent({ sub: 'u1' });
  (event.pathParameters as Record<string, string | undefined>).evaluationId = undefined;
  (event.pathParameters as Record<string, string | undefined>).id = undefined;
  const res = await handler(event);
  assert.equal(res.statusCode, 400);
});

// --- 404 -------------------------------------------------------------------

test('404 when the evaluation does not exist', async () => {
  stubHappyDeps();
  deps.getEvaluationStatus = async () => null;
  const res = await handler(makeEvent({ sub: 'u1' }));
  assert.equal(res.statusCode, 404);
});

test('404 when the evaluation has no working results', async () => {
  stubHappyDeps();
  deps.getEvaluationResults = async () => null;
  const res = await handler(makeEvent({ sub: 'u1' }));
  assert.equal(res.statusCode, 404);
});

// --- Happy path: both matrices + findings-with-dispositions ----------------

test('200 returns both raw and adjusted matrices (the worked example)', async () => {
  stubHappyDeps();
  const res = await handler(makeEvent({ sub: 'jwt-user' }));
  assert.equal(res.statusCode, 200);
  const body = JSON.parse(res.body);

  // Adjusted: A real (not_approved), B dismissed→approved, C N/A→approved.
  assert.equal(body.adjusted.A, 'not_approved');
  assert.equal(body.adjusted.B, 'approved');
  assert.equal(body.adjusted.C, 'approved');

  // Raw (no dispositions) preserved alongside and differs where adjudicated.
  assert.equal(body.raw.A, 'not_approved');
  assert.equal(body.raw.B, 'conditionally_approved');
  assert.equal(body.raw.C, 'not_approved');

  assert.equal(body.evaluationId, 'eval-1');
  assert.equal(body.reviewStatus, 'in_review');
});

// --- reviewStatus is sourced from getReviewStatus, not getEvaluationStatus --

test('200 reviewStatus reflects getReviewStatus (published)', async () => {
  stubHappyDeps();
  // getEvaluationStatus intentionally omits reviewStatus (its projection does
  // not include it); the response must come from the dedicated reader.
  deps.getEvaluationStatus = async () =>
    ({
      status: 'complete',
      currentStage: '',
      serviceName: 'Amazon S3',
      createdAt: 'now',
      userId: 'runner-1',
    }) as any;
  deps.getReviewStatus = async () => 'published';
  const res = await handler(makeEvent({ sub: 'jwt-user' }));
  assert.equal(res.statusCode, 200);
  const body = JSON.parse(res.body);
  assert.equal(body.reviewStatus, 'published');
});

test('200 reviewStatus is null when getReviewStatus returns null', async () => {
  stubHappyDeps();
  deps.getReviewStatus = async () => null;
  const res = await handler(makeEvent({ sub: 'jwt-user' }));
  const body = JSON.parse(res.body);
  assert.equal(body.reviewStatus, null);
});

test('200 findings are paired with their dispositions by id', async () => {
  stubHappyDeps();
  const res = await handler(makeEvent({ sub: 'jwt-user' }));
  const body = JSON.parse(res.body);

  assert.equal(body.findings.length, 3);
  const byId = new Map<string, any>(
    body.findings.map((f: any): [string, any] => [f.findingId, f])
  );
  assert.equal(byId.get(GAP_A.findingId).disposition.state, 'open');
  assert.equal(byId.get(GAP_B.findingId).disposition.state, 'dismissed');
  assert.equal(byId.get(GAP_C.findingId).disposition.state, 'not_applicable');
});

test('200 an un-adjudicated finding has a null disposition and still counts', async () => {
  stubHappyDeps();
  // No dispositions at all — every finding un-adjudicated.
  deps.listDispositions = async () => [];
  const res = await handler(makeEvent({ sub: 'jwt-user' }));
  const body = JSON.parse(res.body);

  // All findings carry a null disposition...
  for (const f of body.findings) {
    assert.equal(f.disposition, null);
  }
  // ...and all still count toward their framework's adjusted verdict.
  assert.equal(body.adjusted.A, 'not_approved');
  assert.equal(body.adjusted.B, 'conditionally_approved');
  assert.equal(body.adjusted.C, 'not_approved');
});

test('200 raw is sourced from the snapshot, unaffected by an edited working finding', async () => {
  stubHappyDeps();
  // Snapshot keeps B as a mitigatable high; the working finding was edited to
  // a hard stop. Raw must reflect the snapshot, adjusted the working set.
  deps.getOriginalSnapshot = async () => analysisOutput([GAP_B]);
  const editedB = { ...GAP_B, isMitigatable: false };
  deps.getEvaluationResults = async () => analysisOutput([editedB]);
  deps.listDispositions = async () => [];

  const res = await handler(makeEvent({ sub: 'jwt-user' }));
  const body = JSON.parse(res.body);
  assert.equal(body.raw.B, 'conditionally_approved'); // from snapshot
  assert.equal(body.adjusted.B, 'not_approved'); // from edited working
});

test('200 falls back to working results as raw when no snapshot exists', async () => {
  stubHappyDeps();
  deps.getOriginalSnapshot = async () => null;
  deps.listDispositions = async () => [];
  const res = await handler(makeEvent({ sub: 'jwt-user' }));
  assert.equal(res.statusCode, 200);
  const body = JSON.parse(res.body);
  // With no snapshot, raw falls back to the working gaps.
  assert.equal(body.raw.A, 'not_approved');
  assert.equal(body.raw.B, 'conditionally_approved');
});

// --- PUBLISHED state: review record recovers excluded findings from snapshot
//     (regression for the publish-trimming bug — Req 7.10, 5.3-5.5, 8.3) ----

test('200 published: excluded findings recovered + all-excluded framework is approved', async () => {
  stubHappyDeps();
  // Simulate the published state: saveAdjudicatedResults trimmed RESULTS.gaps
  // to the surviving OPEN finding (only A). The SNAPSHOT still holds all three,
  // and every disposition is still on record.
  deps.getEvaluationResults = async () => analysisOutput([GAP_A]);
  deps.getOriginalSnapshot = async () => analysisOutput([GAP_A, GAP_B, GAP_C]);
  deps.listDispositions = async () => [
    { findingId: GAP_A.findingId, disposition: disposition('open') },
    { findingId: GAP_B.findingId, disposition: disposition('dismissed') },
    { findingId: GAP_C.findingId, disposition: disposition('not_applicable') },
  ];
  deps.getReviewStatus = async () => 'published';

  const res = await handler(makeEvent({ sub: 'jwt-user' }));
  assert.equal(res.statusCode, 200);
  const body = JSON.parse(res.body);

  const byId = new Map<string, any>(
    body.findings.map((f: any): [string, any] => [f.findingId, f])
  );

  // BUG 1 fixed: the not_applicable finding (C) is back in the record, with
  // its disposition attached.
  assert.ok(byId.has(GAP_C.findingId), 'C (not_applicable) must be recovered');
  assert.equal(byId.get(GAP_C.findingId).disposition.state, 'not_applicable');

  // The dismissed finding (B) is NOW also recovered into the audit record
  // (Req 7.10), shown with its own 'dismissed' disposition — but it still never
  // counts toward a verdict and is never published to the KB.
  assert.ok(byId.has(GAP_B.findingId), 'B (dismissed) must be recovered for the record');
  assert.equal(byId.get(GAP_B.findingId).disposition.state, 'dismissed');

  // The open finding (A) is still present.
  assert.ok(byId.has(GAP_A.findingId));

  // BUG 2 fixed: framework C (all findings excluded) now has an explicit
  // adjusted key of `approved` — not missing (which the UI rendered as
  // "Not Approved").
  assert.equal(body.adjusted.C, 'approved');
  // Framework A's open hard stop still fails.
  assert.equal(body.adjusted.A, 'not_approved');
});
