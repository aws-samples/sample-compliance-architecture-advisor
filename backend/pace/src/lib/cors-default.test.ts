// Unset case: with no FRONTEND_URL, PACE responses carry no CORS headers at
// all, so the browser's same-origin policy applies. The module used to fall
// back to http://localhost:5173 with credentials allowed, which let any page
// served from that origin make credentialed cross-origin reads.
//
// cors.ts reads FRONTEND_URL once, at module load, so this file removes it
// before importing. cors.test.ts covers the configured case and
// cors-empty.test.ts covers an empty value. node:test runs each test file in
// its own process, which keeps the module states isolated.
import { test } from 'node:test';
import assert from 'node:assert/strict';

delete process.env.FRONTEND_URL;

const { corsHeaders } = await import('./cors.js');

const NO_CORS = { 'Content-Type': 'application/json' };
const REQUEST_ORIGINS = [
  undefined,
  '',
  'http://localhost:5173',
  'https://evil.example.com',
  'null',
];

test('unset FRONTEND_URL emits no Access-Control-Allow-Origin and no credentials', () => {
  for (const origin of REQUEST_ORIGINS) {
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
  }
});

test('unset FRONTEND_URL emits no CORS headers of any kind, only Content-Type', () => {
  for (const origin of REQUEST_ORIGINS) {
    assert.deepEqual(corsHeaders(origin), NO_CORS, String(origin));
  }
});

test('setting FRONTEND_URL after module load does not switch CORS on', () => {
  try {
    process.env.FRONTEND_URL = 'https://forge.example.com';
    assert.deepEqual(corsHeaders('https://forge.example.com'), NO_CORS);
  } finally {
    delete process.env.FRONTEND_URL;
  }
});

test('each call returns a new object, so one caller cannot add CORS to another response', () => {
  const first = corsHeaders(undefined);
  first['Access-Control-Allow-Origin'] = '*';
  first['Access-Control-Allow-Credentials'] = 'true';
  assert.deepEqual(corsHeaders(undefined), NO_CORS);
});
