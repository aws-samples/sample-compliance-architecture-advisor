/**
 * Tests for GET /api/audit authorization. Offline via the `deps` seam.
 * 401 without a JWT subject, 403 for an authenticated caller outside the
 * admin/reviewer groups, 200 for either permitted group.
 */

import { test } from 'node:test';
import assert from 'node:assert/strict';
import type { APIGatewayProxyEvent } from 'aws-lambda';
import { PACE_ADMIN_GROUP, REVIEWER_GROUP } from '../../lib/auth-claims.js';
import { handler, deps } from './handler.js';

function makeEvent(opts: { sub?: string; groups?: string[] }): APIGatewayProxyEvent {
  const claims: Record<string, unknown> = {};
  if (opts.sub) claims.sub = opts.sub;
  if (opts.groups) claims['cognito:groups'] = opts.groups;
  return {
    httpMethod: 'GET',
    path: '/api/audit',
    headers: {},
    requestContext: { authorizer: { jwt: { claims } } },
  } as unknown as APIGatewayProxyEvent;
}

let calls = 0;
deps.listAuditEntries = (async () => {
  calls += 1;
  return [{ id: 'a1' }];
}) as unknown as typeof deps.listAuditEntries;

test('401 when the JWT subject is missing', async () => {
  calls = 0;
  const res = await handler(makeEvent({}));
  assert.equal(res.statusCode, 401);
  assert.equal(calls, 0);
});

test('403 for an authenticated caller with no group', async () => {
  calls = 0;
  const res = await handler(makeEvent({ sub: 'u1' }));
  assert.equal(res.statusCode, 403);
  assert.equal(calls, 0);
});

test('403 for an unrelated group', async () => {
  calls = 0;
  const res = await handler(makeEvent({ sub: 'u1', groups: ['forge-internal'] }));
  assert.equal(res.statusCode, 403);
  assert.equal(calls, 0);
});

test('200 for a PACE admin', async () => {
  calls = 0;
  const res = await handler(makeEvent({ sub: 'u1', groups: [PACE_ADMIN_GROUP] }));
  assert.equal(res.statusCode, 200);
  assert.equal(calls, 1);
});

test('200 for a reviewer', async () => {
  calls = 0;
  const res = await handler(makeEvent({ sub: 'u2', groups: [REVIEWER_GROUP] }));
  assert.equal(res.statusCode, 200);
  assert.equal(calls, 1);
});
