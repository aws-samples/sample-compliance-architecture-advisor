// Configured case: with FRONTEND_URL set, every PACE response pins
// Access-Control-Allow-Origin to exactly that origin, with credentials
// allowed, whatever Origin the request carries. localhost is neither an
// allowed origin nor a fallback.
//
// cors.ts reads FRONTEND_URL once, at module load, so this file sets it and
// then imports dynamically. The unset and empty cases need their own module
// instances, so they live in cors-default.test.ts and cors-empty.test.ts.
// node:test runs each test file in its own process, which keeps the module
// states isolated.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import type { APIGatewayProxyEvent } from 'aws-lambda';

const FRONTEND = 'https://forge.example.com';
process.env.FRONTEND_URL = FRONTEND;

const { corsHeaders } = await import('./cors.js');
const { handler: configHandler } = await import(
  '../functions/config/handler.js'
);

const PINNED = {
  'Access-Control-Allow-Origin': FRONTEND,
  'Access-Control-Allow-Headers': 'Content-Type,Authorization',
  'Access-Control-Allow-Methods': 'POST,GET,PUT,DELETE,OPTIONS',
  'Access-Control-Allow-Credentials': 'true',
  'Content-Type': 'application/json',
};

test('the configured origin gets the pinned origin with credentials', () => {
  assert.deepEqual(corsHeaders(FRONTEND), PINNED);
});

test('an untrusted request origin is never reflected', () => {
  for (const origin of [
    'https://evil.example.com',
    'https://forge.example.com.evil.example',
    'null',
    '*',
  ]) {
    assert.deepEqual(corsHeaders(origin), PINNED, origin);
  }
});

test('localhost is not an allowed or fallback origin', () => {
  for (const origin of ['http://localhost:5173', 'http://localhost:3000']) {
    assert.deepEqual(corsHeaders(origin), PINNED, origin);
  }
});

test('an absent request origin gets the pinned origin', () => {
  assert.deepEqual(corsHeaders(undefined), PINNED);
  assert.deepEqual(corsHeaders(''), PINNED);
});

test('FRONTEND_URL is captured at module load; later env changes do not apply', () => {
  const saved = process.env.FRONTEND_URL;
  try {
    process.env.FRONTEND_URL = 'https://other.example.com';
    assert.deepEqual(corsHeaders('https://other.example.com'), PINNED);
    process.env.FRONTEND_URL = '';
    assert.deepEqual(corsHeaders(FRONTEND), PINNED);
    delete process.env.FRONTEND_URL;
    assert.deepEqual(corsHeaders(FRONTEND), PINNED);
  } finally {
    if (saved === undefined) delete process.env.FRONTEND_URL;
    else process.env.FRONTEND_URL = saved;
  }
});

test('each call returns a new object, so one caller cannot change another response', () => {
  const first = corsHeaders(FRONTEND);
  first['Access-Control-Allow-Origin'] = '*';
  delete first['Access-Control-Allow-Credentials'];
  assert.deepEqual(corsHeaders(FRONTEND), PINNED);
});

test('a PACE handler response carries the pinned origin and credentials', async () => {
  const res = await configHandler({
    headers: { origin: 'http://localhost:5173' },
  } as unknown as APIGatewayProxyEvent);
  assert.equal(res.statusCode, 200);
  assert.equal(res.headers?.['Access-Control-Allow-Origin'], FRONTEND);
  assert.equal(res.headers?.['Access-Control-Allow-Credentials'], 'true');
});
