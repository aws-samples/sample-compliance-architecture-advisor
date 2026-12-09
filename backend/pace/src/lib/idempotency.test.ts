/**
 * #137 idempotency tests (PACE): helper seam.
 *
 * node:test + node:assert per repo convention (!22). NOTE: executing these
 * requires !22's esbuild test pass (dist-test/); on this branch they are
 * compiled and run via a temporarily-applied copy of that pass (see MR).
 */
import { test, describe } from 'node:test';
import assert from 'node:assert';
import {
  canonicalPayload,
  fingerprint,
  deriveKey,
  claimPk,
  getExplicitKey,
  validateExplicitKey,
  tryClaim,
  readClaim,
  confirm,
  release,
  DERIVED_WINDOW_SECONDS,
  EXPLICIT_WINDOW_SECONDS,
  STALE_SECONDS,
} from './idempotency.js';
import { suppressionRecord } from './idempotency.js';
import type { APIGatewayProxyEvent } from 'aws-lambda';

function eventWithHeaders(headers: Record<string, string>): APIGatewayProxyEvent {
  return { headers } as unknown as APIGatewayProxyEvent;
}

describe('canonical payload + keys (D4/L1)', () => {
  test('canonical payload sorts keys deterministically', () => {
    const a = canonicalPayload({ b: 2, a: 1 });
    const b = canonicalPayload({ a: 1, b: 2 });
    assert.strictEqual(a, b);
    assert.strictEqual(a, '{"a":1,"b":2}');
  });

  test('derived key is stable, hex, site+user+payload sensitive', () => {
    const c = canonicalPayload({ serviceName: 'EKS', policyIds: ['p1', 'p2'] });
    const k1 = deriveKey('start-evaluation', 'user-a', c);
    assert.strictEqual(k1, deriveKey('start-evaluation', 'user-a', c));
    assert.match(k1, /^[0-9a-f]{64}$/);
    // any component change changes the key
    assert.notStrictEqual(k1, deriveKey('create-policy', 'user-a', c));
    assert.notStrictEqual(k1, deriveKey('start-evaluation', 'user-b', c));
    assert.notStrictEqual(
      k1,
      deriveKey('start-evaluation', 'user-a', canonicalPayload({ serviceName: 'EKS', policyIds: ['p1'] }))
    );
  });

  test('policyIds are key-bearing (upload-then-rerun re-runs)', () => {
    // The load-bearing D4 property: a policy-corpus change alters the key.
    const before = deriveKey('start-evaluation', 'u',
      canonicalPayload({ serviceName: 'EKS', policyIds: ['p1'] }));
    const after = deriveKey('start-evaluation', 'u',
      canonicalPayload({ serviceName: 'EKS', policyIds: ['p1', 'p2-new'] }));
    assert.notStrictEqual(before, after);
  });

  test('claim PK carries site, key-type, and user namespaces (D3)', () => {
    const pk = claimPk('start-evaluation', 'h', 'user-a', 'abc');
    assert.strictEqual(pk, 'IDEMP#start-evaluation#h#user-a#abc');
    assert.notStrictEqual(pk, claimPk('start-evaluation', 'k', 'user-a', 'abc'));
  });

  test('fingerprint is sha256 hex of the canonical payload (L9)', () => {
    const c = canonicalPayload({ x: 1 });
    assert.match(fingerprint(c), /^[0-9a-f]{64}$/);
    assert.strictEqual(fingerprint(c), fingerprint(canonicalPayload({ x: 1 })));
  });
});

describe('explicit key handling (D1/D2)', () => {
  test('reads both header casings; empty means absent', () => {
    assert.strictEqual(getExplicitKey(eventWithHeaders({ 'idempotency-key': 'k1' })), 'k1');
    assert.strictEqual(getExplicitKey(eventWithHeaders({ 'Idempotency-Key': 'k2' })), 'k2');
    assert.strictEqual(getExplicitKey(eventWithHeaders({ 'idempotency-key': '' })), null);
    assert.strictEqual(getExplicitKey(eventWithHeaders({})), null);
  });

  test('validates charset and length; rejects # (the PK delimiter)', () => {
    assert.ok(validateExplicitKey('good-key_1.2'));
    assert.ok(!validateExplicitKey('has space'));
    assert.ok(!validateExplicitKey('has#hash'));
    assert.ok(!validateExplicitKey(''));
    assert.ok(!validateExplicitKey('x'.repeat(129)));
    assert.ok(validateExplicitKey('x'.repeat(128)));
  });
});

describe('D15 suppression record shape', () => {
  test('12-hex fingerprint, sanitized id, null fingerprint allowed', () => {
    const r = suppressionRecord('start-evaluation', 'some-key', 'abc<script>x');
    assert.strictEqual(r.event, 'idempotency.duplicate_suppressed');
    assert.match(r.keyFingerprint as string, /^[0-9a-f]{12}$/);
    assert.ok(!r.replayedId.includes('<'));
    const n = suppressionRecord('process-evaluation-worker', null, 'id');
    assert.strictEqual(n.keyFingerprint, null);
  });
});

describe('window constants (L2/D10)', () => {
  test('derived 900, explicit 86400, stale 90 (locked values)', () => {
    assert.strictEqual(DERIVED_WINDOW_SECONDS, 900);
    assert.strictEqual(EXPLICIT_WINDOW_SECONDS, 86400);
    assert.strictEqual(STALE_SECONDS, 90);
    // stale must be < both windows or a D7 leg goes inert
    assert.ok(STALE_SECONDS < DERIVED_WINDOW_SECONDS);
    assert.ok(STALE_SECONDS < EXPLICIT_WINDOW_SECONDS);
  });
});

// ---------------------------------------------------------------------
// Claim lifecycle against a stateful stub that ENFORCES the condition
// expression semantics (fresh / expired / stale-PENDING re-claim). This is
// what makes the AC4 mutation (stripping the ConditionExpression) fail.
// ---------------------------------------------------------------------

interface StoredItem {
  PK: string; SK: string; createdAt: number; expiresAt: number;
  state: string; resultId: string; statusCode: number;
  responseBody: string; payloadFingerprint: string;
}

/** In-memory DDB stand-in evaluating the exact D7 condition. */
class TableStub {
  items = new Map<string, StoredItem>();
  send(command: unknown): Promise<unknown> {
    const input = (command as { input: Record<string, unknown> }).input;
    // Shape detection (minification-safe): Put has Item; Update has
    // UpdateExpression; Get has Key only.
    if (input.Item) {
      const item = input.Item as StoredItem;
      const cond = input.ConditionExpression as string | undefined;
      const vals = (input.ExpressionAttributeValues ?? {}) as Record<string, number | string>;
      const existing = this.items.get(item.PK);
      if (cond && existing) {
        const now = vals[':now'] as number;
        const stale = vals[':stale'] as number;
        const passes =
          existing.expiresAt < now ||
          (existing.state === 'PENDING' && existing.createdAt < stale);
        if (!passes) {
          const err = new Error('The conditional request failed');
          err.name = 'ConditionalCheckFailedException';
          return Promise.reject(err);
        }
      }
      this.items.set(item.PK, item);
      return Promise.resolve({});
    }
    if (input.Key && !input.UpdateExpression) {
      const key = input.Key as { PK: string };
      return Promise.resolve({ Item: this.items.get(key.PK) });
    }
    if (input.Key && input.UpdateExpression) {
      const key = input.Key as { PK: string };
      const item = this.items.get(key.PK);
      const vals = (input.ExpressionAttributeValues ?? {}) as Record<string, unknown>;
      if (item) {
        if (':confirmed' in vals) item.state = 'CONFIRMED';
        if (':zero' in vals) item.expiresAt = 0;
      }
      return Promise.resolve({});
    }
    return Promise.reject(new Error('unhandled command shape'));
  }
}

describe('claim lifecycle (D7/L5/AC6) against condition-enforcing stub', () => {
  const PK = 'IDEMP#start-evaluation#h#user-a#somekey';

  test('fresh claim wins; identical second claim is a duplicate', async () => {
    const stub = new TableStub();
    const r1 = await tryClaim('start-evaluation', PK, 'id-1', 202, '{"a":1}', 'fp', 900, 1000, stub);
    assert.strictEqual(r1.outcome, 'claimed');
    const r2 = await tryClaim('start-evaluation', PK, 'id-2', 202, '{"a":1}', 'fp', 900, 1010, stub);
    assert.strictEqual(r2.outcome, 'duplicate');
    // the stored claim still carries the ORIGINAL id (AC5's replay source)
    const read = await readClaim(PK, stub);
    assert.ok(read.ok);
    assert.strictEqual(read.item?.resultId, 'id-1');
  });

  test('expired claim re-claims (AC6)', async () => {
    const stub = new TableStub();
    await tryClaim('start-evaluation', PK, 'id-1', 202, '{}', 'fp', 900, 1000, stub);
    const late = await tryClaim('start-evaluation', PK, 'id-2', 202, '{}', 'fp', 900, 1000 + 901, stub);
    assert.strictEqual(late.outcome, 'claimed');
  });

  test('young PENDING replays; stale PENDING re-claims (AC6, 90s boundary)', async () => {
    const stub = new TableStub();
    await tryClaim('start-evaluation', PK, 'id-1', 202, '{}', 'fp', 900, 1000, stub);
    const young = await tryClaim('start-evaluation', PK, 'id-2', 202, '{}', 'fp', 900, 1000 + 89, stub);
    assert.strictEqual(young.outcome, 'duplicate');
    const stale = await tryClaim('start-evaluation', PK, 'id-3', 202, '{}', 'fp', 900, 1000 + 91, stub);
    assert.strictEqual(stale.outcome, 'claimed');
  });

  test('CONFIRMED claim never re-claims via the stale leg (AC11 family)', async () => {
    const stub = new TableStub();
    await tryClaim('start-evaluation', PK, 'id-1', 202, '{}', 'fp', 900, 1000, stub);
    await confirm(PK, stub);
    const later = await tryClaim('start-evaluation', PK, 'id-2', 202, '{}', 'fp', 900, 1000 + 500, stub);
    assert.strictEqual(later.outcome, 'duplicate');
  });

  test('released claim (expiresAt=0) is immediately re-claimable (L5)', async () => {
    const stub = new TableStub();
    await tryClaim('start-evaluation', PK, 'id-1', 202, '{}', 'fp', 900, 1000, stub);
    await release(PK, stub);
    const after = await tryClaim('start-evaluation', PK, 'id-2', 202, '{}', 'fp', 900, 1001, stub);
    assert.strictEqual(after.outcome, 'claimed');
  });

  test('infrastructure error fails open, never throws (D16)', async () => {
    const broken: { send(): Promise<unknown> } = {
      send: () => Promise.reject(new Error('ProvisionedThroughputExceededException')),
    };
    const r = await tryClaim('start-evaluation', PK, 'id', 202, '{}', 'fp', 900, 1000,
      broken as unknown as import('./idempotency.js').SendClient);
    assert.strictEqual(r.outcome, 'error');
  });
});
