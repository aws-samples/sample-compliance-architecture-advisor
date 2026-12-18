/**
 * Tests for GET /api/pace/config. The public candidate is Cognito-only, so
 * the auth provider must default to 'cognito' when AUTH_PROVIDER is unset.
 */

import { test } from 'node:test';
import assert from 'node:assert/strict';
import type { APIGatewayProxyEvent } from 'aws-lambda';
import { handler } from './handler.js';

const event = { headers: {} } as unknown as APIGatewayProxyEvent;

test('authProvider defaults to cognito when AUTH_PROVIDER is unset', async () => {
  delete process.env.AUTH_PROVIDER;
  const res = await handler(event);
  assert.equal(res.statusCode, 200);
  assert.equal(JSON.parse(res.body).authProvider, 'cognito');
});

test('authProvider reflects an explicit AUTH_PROVIDER value', async () => {
  process.env.AUTH_PROVIDER = 'cognito';
  try {
    const res = await handler(event);
    assert.equal(JSON.parse(res.body).authProvider, 'cognito');
  } finally {
    delete process.env.AUTH_PROVIDER;
  }
});

test('response carries pool settings from the environment', async () => {
  process.env.USER_POOL_ID = 'pool-1';
  process.env.USER_POOL_CLIENT_ID = 'client-1';
  try {
    const body = JSON.parse((await handler(event)).body);
    assert.equal(body.userPoolId, 'pool-1');
    assert.equal(body.userPoolClientId, 'client-1');
  } finally {
    delete process.env.USER_POOL_ID;
    delete process.env.USER_POOL_CLIENT_ID;
  }
});
