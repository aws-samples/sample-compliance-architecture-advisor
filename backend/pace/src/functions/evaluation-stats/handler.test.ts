/**
 * Tests for GET /api/pace/evaluations/stats.
 *
 * Offline via the `deps` seam (`!22`). The headline: a review-PUBLISHED eval
 * (reviewStatus === 'published', assessment status stays 'pending_review') MUST
 * count toward the summary cards — counting only `status === 'complete'` is the
 * bug that made the dashboard cards read 0 while the list showed the services.
 */

import { test } from 'node:test';
import assert from 'node:assert/strict';
import type { APIGatewayProxyEvent } from 'aws-lambda';
import { handler, deps } from './handler.js';

function authedEvent(sub: string): APIGatewayProxyEvent {
  return {
    headers: { origin: 'http://localhost:5173' },
    requestContext: { authorizer: { jwt: { claims: { sub } } } },
  } as unknown as APIGatewayProxyEvent;
}

function anonEvent(): APIGatewayProxyEvent {
  return {
    headers: { origin: 'http://localhost:5173' },
    requestContext: { authorizer: undefined },
  } as unknown as APIGatewayProxyEvent;
}

function item(over: Record<string, unknown>) {
  return {
    id: 'EVALUATION#x',
    serviceName: 'svc',
    status: 'pending_review',
    createdAt: '2026-01-01T00:00:00.000Z',
    ...over,
  } as any;
}

test('401 without a JWT user', async () => {
  deps.listEvaluations = async () => [];
  const res = await handler(anonEvent());
  assert.equal(res.statusCode, 401);
});

test('counts review-published evals (status stays pending_review)', async () => {
  // Mirrors the live state: two published evals whose assessment status never
  // flipped to complete. Both must be counted.
  deps.listEvaluations = async () => [
    item({ reviewStatus: 'published', complianceVerdict: 'PASS', completedAt: '2026-10-11T00:00:00.000Z' }),
    item({ reviewStatus: 'published', complianceVerdict: 'PARTIAL', completedAt: '2026-10-09T00:00:00.000Z' }),
    // A pending (not yet published) eval must NOT be counted.
    item({ reviewStatus: 'pending_review', complianceVerdict: 'FAIL' }),
  ];
  const res = await handler(authedEvent('u1'));
  assert.equal(res.statusCode, 200);
  const body = JSON.parse(res.body);
  assert.equal(body.total, 2);
  assert.equal(body.approved, 1);
  assert.equal(body.conditionally_approved, 1);
  assert.equal(body.not_approved, 0);
  // Last evaluated reflects the most recent of the counted evals.
  assert.equal(body.lastEvaluatedAt, '2026-10-11T00:00:00.000Z');
});

test('still counts legacy complete evals', async () => {
  deps.listEvaluations = async () => [
    item({ status: 'complete', complianceVerdict: 'PASS', completedAt: '2026-07-27T00:00:00.000Z' }),
  ];
  const res = await handler(authedEvent('u1'));
  const body = JSON.parse(res.body);
  assert.equal(body.total, 1);
  assert.equal(body.approved, 1);
});

test('an eval both complete AND published is counted once', async () => {
  deps.listEvaluations = async () => [
    item({ status: 'complete', reviewStatus: 'published', complianceVerdict: 'PASS' }),
  ];
  const res = await handler(authedEvent('u1'));
  const body = JSON.parse(res.body);
  assert.equal(body.total, 1);
});
