// Companion to cors.test.ts covering the FRONTEND_URL-UNSET module
// state. Separate file because ALLOWED_ORIGINS is computed once at
// module load; node:test gives each file its own process.
import { test } from 'node:test';
import assert from 'node:assert/strict';

delete process.env.FRONTEND_URL;

const { corsHeaders } = await import('./cors.js');

test('unset FRONTEND_URL falls back to localhost and never emits a wildcard', () => {
  assert.equal(
    corsHeaders(undefined)['Access-Control-Allow-Origin'],
    'http://localhost:5173',
  );
  assert.equal(
    corsHeaders('https://evil.example.com')['Access-Control-Allow-Origin'],
    'http://localhost:5173',
  );
});

test('localhost is still echoed when it is the only allowed origin', () => {
  assert.equal(
    corsHeaders('http://localhost:5173')['Access-Control-Allow-Origin'],
    'http://localhost:5173',
  );
});
