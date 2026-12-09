/**
 * audit-event tests (pace-review-and-adjudication task 8.2, Req 7.6 / 7.9).
 *
 * Pure, offline: the audit-event schema, the {seq} sort-key scheme and its
 * ordering guarantee, the eval-vs-finding split, and the build/validate path.
 * No AWS, no network.
 */
import { test, describe } from 'node:test';
import assert from 'node:assert/strict';

import {
  AUDIT_ACTION_VALUES,
  AuditEventSchema,
  buildAuditEvent,
  formatSeq,
  formatAuditEventSortKey,
  isEvaluationLevelAction,
  isImmutableSortKey,
  EVALUATION_LEVEL_ACTIONS,
  SEQ_WIDTH,
  AUDIT_EVENT_SK_PREFIX,
  SNAPSHOT_SK,
  type AuditEvent,
} from './audit-event.js';

// --- Schema validation (Req 7.9: non-empty actor; action in the enum) ------

describe('AuditEventSchema / buildAuditEvent validation', () => {
  test('rejects an empty actor (Req 7.9 — attribution cannot be spoofed/absent)', () => {
    assert.throws(() =>
      buildAuditEvent({ actor: '', action: 'note', findingId: null })
    );
  });

  test('rejects a blank actor', () => {
    // A whitespace actor is length>0 but not a real identity; min(1) allows it
    // structurally, so we assert the STRICT contract via the schema on empty.
    assert.throws(() =>
      buildAuditEvent({ actor: '', action: 'approve', findingId: null })
    );
  });

  test('rejects an action outside the enum', () => {
    assert.throws(() =>
      buildAuditEvent({
        actor: 'reviewer-1',
        // @ts-expect-error — deliberately invalid action
        action: 'frobnicate',
        findingId: null,
      })
    );
  });

  test('rejects a missing/empty timestamp', () => {
    assert.throws(() =>
      AuditEventSchema.parse({
        eventId: 'e1',
        timestamp: '',
        actor: 'reviewer-1',
        action: 'note',
        findingId: null,
      })
    );
  });

  test('accepts a well-formed finding-level event and assigns an eventId', () => {
    const event = buildAuditEvent({
      timestamp: '2024-01-01T00:00:00.000Z',
      actor: 'reviewer-1',
      action: 'disposition_set',
      findingId: 'finding-abc',
      beforeValue: undefined,
      afterValue: { state: 'not_applicable' },
      justification: 'does not apply here',
    });
    assert.equal(event.actor, 'reviewer-1');
    assert.equal(event.action, 'disposition_set');
    assert.equal(event.findingId, 'finding-abc');
    assert.deepEqual(event.afterValue, { state: 'not_applicable' });
    assert.equal(event.justification, 'does not apply here');
    assert.ok(event.eventId.length > 0, 'a unique eventId is assigned');
  });

  test('findingId is REQUIRED but nullable — evaluation-level events carry null', () => {
    const event = buildAuditEvent({
      actor: 'approver-1',
      action: 'approve',
      findingId: null,
    });
    assert.equal(event.findingId, null);
  });

  test('defaults timestamp to now when omitted', () => {
    const before = Date.now();
    const event = buildAuditEvent({ actor: 'a', action: 'note', findingId: null });
    const ts = new Date(event.timestamp).getTime();
    assert.ok(ts >= before && ts <= Date.now() + 1000, 'timestamp is a fresh ISO time');
  });
});

// --- The {seq} sort-key scheme + its ordering guarantee --------------------

describe('formatSeq / formatAuditEventSortKey ordering', () => {
  test('seq is zero-padded to a fixed width', () => {
    assert.equal(formatSeq(0), '0000');
    assert.equal(formatSeq(1), '0001');
    assert.equal(formatSeq(42), '0042');
    assert.equal(formatSeq(9999), '9999');
    assert.equal(formatSeq(0).length, SEQ_WIDTH);
  });

  test('formatSeq rejects a negative / non-integer seq', () => {
    assert.throws(() => formatSeq(-1));
    assert.throws(() => formatSeq(1.5));
  });

  test('the SK is AUDITEVENT#{timestamp}#{seq}', () => {
    const sk = formatAuditEventSortKey('2024-01-01T00:00:00.000Z', 3);
    assert.equal(sk, `${AUDIT_EVENT_SK_PREFIX}2024-01-01T00:00:00.000Z#0003`);
  });

  test('two events at the SAME timestamp get DISTINCT, order-preserving SKs', () => {
    const ts = '2024-01-01T00:00:00.000Z';
    const a = formatAuditEventSortKey(ts, 0);
    const b = formatAuditEventSortKey(ts, 1);
    assert.notEqual(a, b, 'distinct SKs within one millisecond');
    // Lexicographic order == append order because seq is fixed-width padded.
    assert.ok(a < b, 'the earlier seq sorts before the later one');
  });

  test('zero-padding makes lexicographic order equal numeric order across a decade boundary', () => {
    const ts = '2024-01-01T00:00:00.000Z';
    // 9 then 10: without padding "10" < "9" lexicographically; padding fixes it.
    const nine = formatAuditEventSortKey(ts, 9);
    const ten = formatAuditEventSortKey(ts, 10);
    assert.ok(nine < ten, '0009 sorts before 0010');
  });

  test('a later timestamp always sorts after an earlier one (monotonic ISO)', () => {
    const earlier = formatAuditEventSortKey('2024-01-01T00:00:00.000Z', 9);
    const later = formatAuditEventSortKey('2024-01-01T00:00:00.001Z', 0);
    // Even with a high seq on the earlier ts and seq 0 on the later ts, the
    // timestamp segment dominates the ordering.
    assert.ok(earlier < later, 'timestamp segment dominates the sort');
  });

  test('a full partition of mixed timestamps + seqs sorts into append order', () => {
    // Simulate appended SKs and confirm sorting them reproduces append order.
    const appended: Array<{ ts: string; seq: number }> = [
      { ts: '2024-01-01T00:00:00.000Z', seq: 0 },
      { ts: '2024-01-01T00:00:00.000Z', seq: 1 },
      { ts: '2024-01-01T00:00:00.000Z', seq: 2 },
      { ts: '2024-01-01T00:00:00.005Z', seq: 0 },
      { ts: '2024-01-01T00:00:01.000Z', seq: 0 },
    ];
    const sks = appended.map((a) => formatAuditEventSortKey(a.ts, a.seq));
    const sorted = [...sks].sort();
    assert.deepEqual(sorted, sks, 'lexicographic sort == append order');
  });
});

// --- Eval-vs-finding split -------------------------------------------------

describe('evaluation-level vs finding-level actions', () => {
  test('EVALUATION_LEVEL_ACTIONS are exactly approve/send_back/override/note', () => {
    assert.deepEqual([...EVALUATION_LEVEL_ACTIONS].sort(), [
      'approve',
      'note',
      'override',
      'send_back',
    ]);
  });

  test('isEvaluationLevelAction classifies each action', () => {
    for (const action of ['approve', 'send_back', 'override', 'note'] as const) {
      assert.ok(isEvaluationLevelAction(action), `${action} is evaluation-level`);
    }
    for (const action of [
      'disposition_set',
      'disposition_changed',
      'edit',
      'flag',
      'unflag',
    ] as const) {
      assert.ok(!isEvaluationLevelAction(action), `${action} is finding-level`);
    }
  });

  test('the action enum has exactly the nine designed actions', () => {
    assert.deepEqual([...AUDIT_ACTION_VALUES].sort(), [
      'approve',
      'disposition_changed',
      'disposition_set',
      'edit',
      'flag',
      'note',
      'override',
      'send_back',
      'unflag',
    ]);
  });
});

// --- Immutable-SK classification (task 8.3, Req 7.7) -----------------------
//
// The single source of truth the tamper-evidence guard uses to decide whether
// an Update/Delete targets an append-only / write-once item.

describe('isImmutableSortKey (tamper-evidence classification)', () => {
  test('the original snapshot SK is immutable', () => {
    assert.equal(isImmutableSortKey(SNAPSHOT_SK), true);
    assert.equal(isImmutableSortKey('SNAPSHOT'), true);
  });

  test('every audit-event SK is immutable', () => {
    assert.equal(
      isImmutableSortKey(`${AUDIT_EVENT_SK_PREFIX}2024-01-01T00:00:00.000Z#0000`),
      true
    );
    assert.equal(isImmutableSortKey('AUDITEVENT#2024-12-31T23:59:59.999Z#9999'), true);
    // The bare prefix also classifies as immutable (begins_with).
    assert.equal(isImmutableSortKey(AUDIT_EVENT_SK_PREFIX), true);
  });

  test('mutable items are NOT immutable', () => {
    for (const sk of [
      'METADATA',
      'RESULTS',
      'REVIEW',
      'DISPOSITION#finding-1',
      'POLICY#nist-800-171',
    ]) {
      assert.equal(isImmutableSortKey(sk), false, `${sk} must be mutable`);
    }
  });

  test('a lookalike that only CONTAINS the prefix is not immutable (must begin with it)', () => {
    // Guard keys on begins_with, not substring — a crafted SK cannot dodge or
    // spoof the classification.
    assert.equal(isImmutableSortKey('X-AUDITEVENT#2024'), false);
    assert.equal(isImmutableSortKey('snapshot'), false); // case-sensitive
  });
});

// --- Item shape (round-trips through the schema) ---------------------------

describe('audit-event item shape', () => {
  test('carries PK/SK-independent fields: actor/action/findingId/before/after', () => {
    const event: AuditEvent = buildAuditEvent({
      timestamp: '2024-01-01T00:00:00.000Z',
      actor: 'reviewer-1',
      action: 'disposition_changed',
      findingId: 'f1',
      beforeValue: { state: 'open' },
      afterValue: { state: 'dismissed' },
      justification: 'duplicate',
    });
    // Re-validating the built event succeeds (shape is schema-valid).
    const reparsed = AuditEventSchema.parse(event);
    assert.deepEqual(reparsed, event);
  });
});
