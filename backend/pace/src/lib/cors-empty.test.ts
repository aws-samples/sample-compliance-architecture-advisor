// Empty case, which is what infra deploys by default:
// infra/stacks/constructs/pace_compute.py sets FRONTEND_URL from
// frontend.allowed_origin, and the shipped deployment configs leave that
// empty. A present but empty FRONTEND_URL must behave exactly like an unset
// one: no CORS headers at all, and no localhost fallback.
//
// cors.ts reads FRONTEND_URL once, at module load, so this file sets it
// before importing. node:test runs each test file in its own process.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import type { APIGatewayProxyEvent } from 'aws-lambda';

process.env.FRONTEND_URL = '';

const { corsHeaders } = await import('./cors.js');
const { handler: configHandler } = await import(
  '../functions/config/handler.js'
);

const NO_CORS = { 'Content-Type': 'application/json' };

test('empty FRONTEND_URL emits no Access-Control-Allow-Origin and no credentials', () => {
  for (const origin of [
    undefined,
    'http://localhost:5173',
    'https://evil.example.com',
  ]) {
    const headers = corsHeaders(origin);
    assert.equal(
      Object.hasOwn(headers, 'Access-Control-Allow-Origin'),
      false,
      String(origin),
    );
    assert.equal(
      Object.hasOwn(headers, 'Access-Control-Allow-Credentials'),
      false,
      String(origin),
    );
    assert.deepEqual(headers, NO_CORS, String(origin));
  }
});

test('a PACE handler response carries no CORS headers when FRONTEND_URL is empty', async () => {
  const res = await configHandler({
    headers: { origin: 'http://localhost:5173' },
  } as unknown as APIGatewayProxyEvent);
  assert.equal(res.statusCode, 200);
  const corsNames = Object.keys(res.headers ?? {}).filter((name) =>
    name.toLowerCase().startsWith('access-control-'),
  );
  assert.deepEqual(corsNames, []);
  assert.equal(res.headers?.['Content-Type'], 'application/json');
});
