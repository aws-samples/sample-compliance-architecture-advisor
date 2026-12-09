// cors.ts reads FRONTEND_URL once, at module load, to build
// ALLOWED_ORIGINS. Env must therefore be set BEFORE the module is
// evaluated, so this file sets it and then dynamically imports.
// The FRONTEND_URL-unset case needs a different module instance, so it
// lives in cors-default.test.ts — node:test runs each file in its own
// process, which is what keeps the two module states isolated.
import { test } from 'node:test';
import assert from 'node:assert/strict';

process.env.FRONTEND_URL = 'https://forge.example.com';

const { corsHeaders } = await import('./cors.js');

test('an allowed origin is echoed back', () => {
  const headers = corsHeaders('https://forge.example.com');
  assert.equal(
    headers['Access-Control-Allow-Origin'],
    'https://forge.example.com',
  );
});

test('the hardcoded localhost dev origin is allowed', () => {
  const headers = corsHeaders('http://localhost:5173');
  assert.equal(headers['Access-Control-Allow-Origin'], 'http://localhost:5173');
});

test('a disallowed origin falls back to ALLOWED_ORIGINS[0]', () => {
  const headers = corsHeaders('https://evil.example.com');
  assert.equal(
    headers['Access-Control-Allow-Origin'],
    'https://forge.example.com',
  );
});

test('an absent origin falls back to ALLOWED_ORIGINS[0]', () => {
  assert.equal(
    corsHeaders(undefined)['Access-Control-Allow-Origin'],
    'https://forge.example.com',
  );
});

test('the rest of the CORS header set is stable', () => {
  const headers = corsHeaders('https://forge.example.com');
  assert.equal(headers['Access-Control-Allow-Headers'], 'Content-Type,Authorization');
  assert.equal(
    headers['Access-Control-Allow-Methods'],
    'POST,GET,PUT,DELETE,OPTIONS',
  );
  assert.equal(headers['Access-Control-Allow-Credentials'], 'true');
  assert.equal(headers['Content-Type'], 'application/json');
});
