/**
 * create-policy s3Key ownership tests (PCSR F28). The key must match
 * policies/user-uploaded/{caller}/{uuid}.(md|txt) for the authenticated caller.
 * Runs offline: the idempotency layer and DynamoDB client are stubbed via deps.
 */
import { test, describe, beforeEach } from 'node:test';
import assert from 'node:assert/strict';

const { PACE_ADMIN_GROUP } = await import('../../lib/auth-claims.js');
const { handler, deps } = await import('./handler.js');
const { isOwnedPolicyKey, buildPolicyKey } = await import('../../lib/policy-key.js');

const UUID = '3f2b8c1e-5a4d-4e6f-9b0a-1c2d3e4f5a6b';
const OTHER_UUID = '11111111-2222-3333-4444-555555555555';

function event(sub: string, s3Key: string): any {
  return {
    httpMethod: 'POST',
    path: '/api/policies',
    headers: { origin: 'http://localhost' },
    body: JSON.stringify({
      name: 'p',
      s3Key,
      frameworkType: 'NIST',
      version: '1',
      tags: [],
      fileSize: 10,
    }),
    requestContext: {
      authorizer: { jwt: { claims: { sub, 'cognito:groups': [PACE_ADMIN_GROUP] } } },
    },
  };
}

describe('create-policy s3Key ownership', () => {
  let sent = 0;
  beforeEach(() => {
    sent = 0;
    const idem = deps.idem as any;
    deps.idem = {
      ...idem,
      getExplicitKey: () => null,
      tryClaim: async () => ({ outcome: 'claimed' }),
      confirm: async () => undefined,
    } as any;
    deps.docClient = { send: async () => { sent += 1; } };
  });

  test('accepts a key issued for the caller', async () => {
    const res = await handler(event('user-1', `policies/user-uploaded/user-1/${UUID}.md`));
    assert.equal(res.statusCode, 201);
    assert.equal(sent, 1);
  });

  test('accepts .txt for the caller', async () => {
    const res = await handler(event('user-1', `policies/user-uploaded/user-1/${UUID}.txt`));
    assert.equal(res.statusCode, 201);
  });

  test('rejects a wrong prefix', async () => {
    const res = await handler(event('user-1', `validated-services/user-1/${UUID}.md`));
    assert.equal(res.statusCode, 400);
    assert.equal(sent, 0);
  });

  test("rejects another user's prefix", async () => {
    const res = await handler(event('user-1', `policies/user-uploaded/user-2/${OTHER_UUID}.md`));
    assert.equal(res.statusCode, 400);
    assert.equal(sent, 0);
  });

  test('rejects path traversal', async () => {
    for (const key of [
      `policies/user-uploaded/user-1/../user-2/${UUID}.md`,
      `policies/user-uploaded/user-1/../../secrets.md`,
      `policies/user-uploaded/user-1/%2e%2e/${UUID}.md`,
      `policies/user-uploaded/user-1/a/${UUID}.md`,
      `policies/user-uploaded/user-1/${UUID}.md/../x.md`,
      `policies/user-uploaded/user-1/not-a-uuid.md`,
      `policies/user-uploaded/user-1/${UUID}.exe`,
    ]) {
      const res = await handler(event('user-1', key));
      assert.equal(res.statusCode, 400, key);
    }
    assert.equal(sent, 0);
  });
});

describe('policy-key helpers', () => {
  test('presign format round-trips through the validator', () => {
    const key = buildPolicyKey('us-east-1_abc|sub', UUID, 'md');
    assert.equal(isOwnedPolicyKey('us-east-1_abc|sub', key), true);
    assert.equal(isOwnedPolicyKey('someone-else', key), false);
  });
});
