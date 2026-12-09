/**
 * The append-only audit EVENT log — type, action vocabulary, Zod schema, and
 * the sort-key / sequence scheme (pace-review-and-adjudication task 8.2,
 * Requirement 7.6; actor-from-JWT is Req 7.9 / 8.4).
 *
 * WHAT THIS IS
 * ------------
 * The design's Data Models section defines a third audit layer beside the
 * REVIEW session (task 8.1) and the per-finding DISPOSITION items: an
 * APPEND-ONLY event log. Every adjudication action writes ONE immutable
 * `AUDITEVENT#{timestamp}#{seq}` item under the evaluation, so the full
 * SEQUENCE of decisions is recoverable — not merely the final state. The
 * finding layer answers "what is the final call on each finding"; the event
 * layer answers "how did the record reach that state, in order".
 *
 * This module holds the PURE, offline-testable core (the type, the action
 * enum, the validating schema, and the SK/seq derivation). The DynamoDB
 * writer (`appendAuditEvent`) and reader (`listAuditEvents`) live in
 * `dynamo-client.ts` and build on the helpers here.
 *
 * THE ITEM SHAPE (design Data Models — the AUDIT_EVENT item)
 * ----------------------------------------------------------
 *   PK: EVALUATION#{evaluationId}
 *   SK: AUDITEVENT#{timestamp}#{seq}
 *   eventId       — a unique id for the event
 *   timestamp     — ISO-8601 event time
 *   actor         — the VERIFIED JWT identity (Req 7.9); never a client field
 *   action        — one of AUDIT_ACTION_VALUES (the typed enum below)
 *   findingId     — the finding for finding-level actions; NULL for
 *                   evaluation-level actions (approve/send_back/override/note)
 *   beforeValue   — prior value (JSON), where applicable
 *   afterValue    — new value (JSON), where applicable
 *   justification — where the action carried one
 *
 * THE {seq} ORDERING SCHEME AND ITS GUARANTEE
 * -------------------------------------------
 * The SK is `AUDITEVENT#{ISO-8601 timestamp}#{seq}`, where `seq` is a
 * ZERO-PADDED, fixed-width decimal counter (see `SEQ_WIDTH` /
 * `formatAuditEventSortKey`). Two facts give a total, chronological ordering
 * under DynamoDB's lexicographic sort of the SK string:
 *
 *   1. The timestamp is ISO-8601 with millisecond precision. ISO-8601 in UTC
 *      (`...Z`) is lexicographically monotonic with time — a later instant
 *      always sorts after an earlier one as a plain string — so events in
 *      different milliseconds already sort chronologically by the timestamp
 *      segment alone.
 *   2. Within a SINGLE millisecond, the timestamp segment is identical, so the
 *      `seq` segment breaks the tie. Because `seq` is zero-padded to a FIXED
 *      width, its lexicographic order equals its numeric order (`0000 < 0001 <
 *      ... < 0009 < 0010`), and the caller assigns `seq` from the count of
 *      events already stored at that timestamp — so the second event in a
 *      millisecond gets a strictly greater `seq` than the first. Distinct SKs,
 *      preserved order.
 *
 * The guarantee: querying the partition with `begins_with(SK, 'AUDITEVENT#')`
 * ascending yields the events in the exact order they were appended, even when
 * several share a millisecond. `listAuditEvents` relies on this for the audit
 * export (task 8.5) and for replaying the decision history.
 *
 * APPEND-ONLY
 * -----------
 * The write path (`appendAuditEvent`) does a CONDITIONAL put
 * (`attribute_not_exists(SK)`) so a given SK is never overwritten — the log
 * only ever grows. Cross-handler ENFORCEMENT that NO OTHER handler can
 * UpdateItem/DeleteItem an `AUDITEVENT#` (or `SNAPSHOT`) item is task 8.3; this
 * module only guarantees the WRITE path appends and never updates.
 *
 * TRUST (Req 7.9 / 8.4)
 * ---------------------
 * `actor` is the VERIFIED JWT identity, passed in by the action layer as
 * `ctx.actor` — NEVER derived from a client-supplied field. The schema
 * REQUIRES a non-empty `actor`, so an event with no attribution cannot be
 * written; the action layer supplies `ctx.actor` and nothing else can reach
 * this field.
 */

import { z } from 'zod';
import { randomUUID } from 'node:crypto';

/**
 * The typed audit-action vocabulary (design Data Models `action` enum).
 *
 * Finding-level actions carry a `findingId`; evaluation-level actions carry
 * `findingId: null`:
 *   - disposition_set     — a disposition recorded where NONE existed before.
 *   - disposition_changed — a disposition recorded OVER a prior disposition.
 *   - edit                — a finding's content was edited.
 *   - flag                — a follow-up flag was raised.
 *   - unflag              — a follow-up flag was cleared.
 *   - approve             — the evaluation was approved (evaluation-level).
 *   - send_back           — the evaluation was sent back (evaluation-level).
 *   - override            — the verdict was overridden (evaluation-level).
 *   - note                — a review note was added (evaluation-level).
 */
export const AUDIT_ACTION_VALUES = [
  'disposition_set',
  'disposition_changed',
  'edit',
  'flag',
  'unflag',
  'approve',
  'send_back',
  'override',
  'note',
] as const;

export const AuditActionSchema = z.enum(AUDIT_ACTION_VALUES);

/** One of the stable audit-action codes. */
export type AuditAction = z.infer<typeof AuditActionSchema>;

/**
 * The set of EVALUATION-LEVEL actions — those whose `findingId` is null
 * (design: "Evaluation-level actions carry a null findingId"). Exported so the
 * action layer and tests share one source of truth for the finding-vs-eval
 * split rather than re-listing it.
 */
export const EVALUATION_LEVEL_ACTIONS: readonly AuditAction[] = [
  'approve',
  'send_back',
  'override',
  'note',
] as const;

/**
 * The validated audit-event record.
 *
 * `findingId` is REQUIRED but NULLABLE: a finding-level event carries the
 * finding's stable id; an evaluation-level event carries `null` (never
 * undefined) so the null is an explicit, stored fact rather than an omission.
 * `before`/`after`/`justification` are optional (not every action has a
 * meaningful before/after or a justification).
 *
 * `actor` MUST be non-empty (Req 7.9) — the verified JWT identity. `action`
 * MUST be in the enum. `timestamp` MUST be a non-empty ISO-8601 string.
 */
export const AuditEventSchema = z.object({
  /** Unique id for the event (defaulted by the builder when omitted). */
  eventId: z.string().min(1),
  /** ISO-8601 event time. Also forms the ordering-critical SK timestamp. */
  timestamp: z.string().min(1),
  /** VERIFIED JWT identity. Non-empty by contract (Req 7.9). */
  actor: z.string().min(1),
  /** One of the stable action codes. */
  action: AuditActionSchema,
  /** Finding id for finding-level events; null for evaluation-level events. */
  findingId: z.string().min(1).nullable(),
  /** Prior value (where applicable) — a passthrough JSON object. */
  beforeValue: z.record(z.string(), z.unknown()).optional(),
  /** New value (where applicable) — a passthrough JSON object. */
  afterValue: z.record(z.string(), z.unknown()).optional(),
  /** Justification (where the action carried one). */
  justification: z.string().optional(),
});

/** The validated audit-event record. */
export type AuditEvent = z.infer<typeof AuditEventSchema>;

/**
 * The input shape an action layer supplies to record an event — everything
 * except the generated `eventId` (which the builder assigns) and with
 * `timestamp` optional (defaulted to now). Keeps callers from having to mint an
 * id or read the clock themselves.
 */
export interface AuditEventInput {
  timestamp?: string;
  actor: string;
  action: AuditAction;
  findingId: string | null;
  beforeValue?: Record<string, unknown>;
  afterValue?: Record<string, unknown>;
  justification?: string;
}

/** The SK prefix for every audit-event item under an evaluation. */
export const AUDIT_EVENT_SK_PREFIX = 'AUDITEVENT#';

/**
 * The literal sort key of the immutable original snapshot item (task 4,
 * Req 7.4). Its single source of truth lives here beside the audit-event SK
 * prefix so the tamper-evidence guard (task 8.3) classifies both immutable
 * item kinds from ONE place.
 */
export const SNAPSHOT_SK = 'SNAPSHOT';

/**
 * Is `sk` the sort key of an APPEND-ONLY / WRITE-ONCE item that must never be
 * updated or deleted (task 8.3, Req 7.7)?
 *
 * The two immutable item kinds under an evaluation are:
 *   - the original AI snapshot   (`SK === 'SNAPSHOT'`, write-once — task 4)
 *   - every audit event          (`SK` begins with `'AUDITEVENT#'`, append-only
 *                                  — task 8.2)
 *
 * These records ARE the tamper-evidence: the snapshot is the as-generated
 * baseline every edit is diffed against, and the event log is the ordered
 * decision history. An UpdateItem or DeleteItem against either would silently
 * rewrite history, so the shared write path (task 8.3) refuses it.
 *
 * Pure, exported, and the SINGLE source of truth for "is this SK immutable" so
 * the guard and its tests never re-list the literals. Everything else
 * (METADATA, RESULTS, REVIEW, DISPOSITION#…, POLICY#…) is mutable and returns
 * false — those items are legitimately updated/deleted (a reviewer changes a
 * disposition; deleting an evaluation removes its METADATA/RESULTS).
 */
export function isImmutableSortKey(sk: string): boolean {
  return sk === SNAPSHOT_SK || sk.startsWith(AUDIT_EVENT_SK_PREFIX);
}

/**
 * The fixed width of the zero-padded `{seq}` segment.
 *
 * Wide enough that the number of events sharing a SINGLE millisecond will not
 * realistically overflow it (10,000 events in one ms is far beyond any human
 * review). Fixed width is what makes lexicographic order equal numeric order,
 * which is the whole ordering guarantee within a millisecond.
 */
export const SEQ_WIDTH = 4;

/**
 * Format the `{seq}` segment: a non-negative integer zero-padded to
 * `SEQ_WIDTH`. Exported and pure so the padding scheme is unit-testable.
 *
 * A seq at or beyond the fixed width is NOT truncated — it is emitted at full
 * width (losing the strict lexicographic==numeric guarantee only in the
 * astronomically unlikely >10k-events-per-ms case). We prefer a correct id
 * over silently dropping digits.
 */
export function formatSeq(seq: number): string {
  if (!Number.isInteger(seq) || seq < 0) {
    throw new Error(`seq must be a non-negative integer, got: ${String(seq)}`);
  }
  return String(seq).padStart(SEQ_WIDTH, '0');
}

/**
 * Build the audit-event sort key: `AUDITEVENT#{timestamp}#{seq}`.
 *
 * `seq` is the count of events already stored at this exact `timestamp` (0 for
 * the first). Because the timestamp is monotonic ISO-8601 and `seq` is
 * fixed-width zero-padded, the resulting SKs sort lexicographically in
 * append order — see the module header's ordering guarantee.
 *
 * Pure and exported so the SK scheme has a single source of truth and is
 * unit-testable without a table.
 */
export function formatAuditEventSortKey(timestamp: string, seq: number): string {
  if (timestamp.length === 0) {
    throw new Error('audit-event timestamp must be non-empty');
  }
  return `${AUDIT_EVENT_SK_PREFIX}${timestamp}#${formatSeq(seq)}`;
}

/**
 * Normalize an `AuditEventInput` into a fully-formed, VALIDATED `AuditEvent`:
 * assign a unique `eventId` if absent, default `timestamp` to now, and run the
 * whole thing through `AuditEventSchema` so a bad actor/action/timestamp is
 * rejected BEFORE any DynamoDB call (mirrors the disposition write path).
 *
 * Pure (aside from the clock/uuid defaults) and exported so the action layer
 * and tests build a valid event the same way.
 */
export function buildAuditEvent(input: AuditEventInput): AuditEvent {
  const candidate = {
    eventId: randomUUID(),
    timestamp: input.timestamp ?? new Date().toISOString(),
    actor: input.actor,
    action: input.action,
    findingId: input.findingId,
    beforeValue: input.beforeValue,
    afterValue: input.afterValue,
    justification: input.justification,
  };
  return AuditEventSchema.parse(candidate);
}

/**
 * Is this action an EVALUATION-LEVEL action (findingId must be null)?
 *
 * Pure predicate exported so the writer/tests can assert the finding-vs-eval
 * split from one source of truth.
 */
export function isEvaluationLevelAction(action: AuditAction): boolean {
  return (EVALUATION_LEVEL_ACTIONS as readonly string[]).includes(action);
}
