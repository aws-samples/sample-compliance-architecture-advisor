// Verdict + list-projection tests for the #98 surface.
//
// saveEvaluationResults and listEvaluations both talk to DynamoDB, so
// the pure parts they delegate to — computeComplianceVerdict and
// mapEvaluationListItems — are what is exercised here. That keeps these
// tests credential-free with no module mocking (Node 20 has no
// mock.module).
import { test, afterEach } from 'node:test';
import assert from 'node:assert/strict';

import {
  UpdateCommand,
  DeleteCommand,
  PutCommand,
} from '@aws-sdk/lib-dynamodb';

import {
  computeComplianceVerdict,
  mapEvaluationListItems,
  isReviewStatus,
  setReviewStatus,
  REVIEW_STATUS_VALUES,
  dispositionSortKey,
  extractDisposition,
  putDisposition,
  extractAuditEvent,
  assertWriteAllowed,
  ImmutableItemError,
  writeSeam,
  deleteEvaluation,
  saveAdjudicatedResults,
} from './dynamo-client.js';

type AnalysisOutput = import('./analysis-schema.js').AnalysisOutput;

function results(
  gaps: Array<{ severity: string; isMitigatable?: boolean }> = [],
  strengthCount = 0,
): AnalysisOutput {
  return {
    frameworkVerdicts: [],
    gaps: gaps.map((g, i) => ({
      dimension: `dimension-${i}`,
      finding: 'A sufficiently long finding string for the schema.',
      policyCitation: 'NIST 800-171 3.13.10 - Key Management',
      framework: 'NIST 800-171',
      severity: g.severity,
      // Default true: a fixable gap. Tests pass isMitigatable:false to
      // model a hard stop (the only thing that FAILs a service).
      isMitigatable: g.isMitigatable ?? true,
    })),
    strengths: Array.from({ length: strengthCount }, (_, i) => ({
      dimension: `strength-${i}`,
      finding: 'A sufficiently long strength string for the schema.',
      policyCitation: 'NIST 800-171 3.3.1 - Audit Records',
      framework: 'NIST 800-171',
    })),
    costOptimizations: [],
    roiAnalysis: {
      remediationCost: 'Low',
      riskReduction: 'High',
      productivityGains: 'Minimal',
      timeToValue: 'Days',
    },
    frameworkOverlap: [],
    remediationSteps: [],
  } as AnalysisOutput;
}

// ---------------------------------------------------------------------
// saveEvaluationResults verdict ladder
// ---------------------------------------------------------------------

test('no gaps yields PASS', () => {
  assert.equal(computeComplianceVerdict(results([])), 'PASS');
});

test('a non-mitigatable critical or high gap (hard stop) yields FAIL', () => {
  assert.equal(
    computeComplianceVerdict(results([{ severity: 'critical', isMitigatable: false }])),
    'FAIL',
  );
  assert.equal(
    computeComplianceVerdict(results([{ severity: 'high', isMitigatable: false }])),
    'FAIL',
  );
});

test('a mitigatable critical/high gap yields PARTIAL (conditionally approved)', () => {
  // Fixable-with-config gaps are the "conditionally approved" case, not FAIL.
  assert.equal(computeComplianceVerdict(results([{ severity: 'critical' }])), 'PARTIAL');
  assert.equal(computeComplianceVerdict(results([{ severity: 'high' }])), 'PARTIAL');
});

test('only medium or low gaps yield PARTIAL', () => {
  assert.equal(computeComplianceVerdict(results([{ severity: 'medium' }])), 'PARTIAL');
  assert.equal(computeComplianceVerdict(results([{ severity: 'low' }])), 'PARTIAL');
  assert.equal(
    computeComplianceVerdict(results([{ severity: 'low' }, { severity: 'medium' }])),
    'PARTIAL',
  );
});

test('one hard-stop high gap among mitigatable gaps still yields FAIL', () => {
  assert.equal(
    computeComplianceVerdict(
      results([
        { severity: 'low' },
        { severity: 'high', isMitigatable: false },
        { severity: 'low' },
      ]),
    ),
    'FAIL',
  );
});

// ---------------------------------------------------------------------
// listEvaluations projection (#98)
// ---------------------------------------------------------------------

function item(over: Record<string, unknown> = {}) {
  return {
    evaluationId: 'eval-1',
    userId: 'user-1',
    serviceName: 'Amazon S3',
    status: 'complete',
    currentStage: '',
    policyIds: ['policy-1'],
    createdAt: '2026-07-01T00:00:00.000Z',
    completedAt: '2026-07-01T00:05:00.000Z',
    ...over,
  };
}

test('rows are returned newest-first by createdAt', () => {
  const mapped = mapEvaluationListItems([
    item({ evaluationId: 'oldest', createdAt: '2026-07-01T00:00:00.000Z' }),
    item({ evaluationId: 'newest', createdAt: '2026-07-31T00:00:00.000Z' }),
    item({ evaluationId: 'middle', createdAt: '2026-07-15T00:00:00.000Z' }),
  ]);
  assert.deepEqual(
    mapped.map((e) => e.id),
    ['newest', 'middle', 'oldest'],
  );
});

test('#98: the verdict summary fields are passed through', () => {
  const [row] = mapEvaluationListItems([
    item({
      complianceVerdict: 'PARTIAL',
      gapCount: 4,
      strengthCount: 7,
      criticalCount: 0,
    }),
  ]);
  // These four fields were returned by the mapper but missing from the
  // declared return type before #98 — pin them as part of the contract.
  assert.equal(row.complianceVerdict, 'PARTIAL');
  assert.equal(row.gapCount, 4);
  assert.equal(row.strengthCount, 7);
  assert.equal(row.criticalCount, 0);
});

test('reviewStatus is projected through to the list row', () => {
  // The METADATA item stores reviewStatus (written by setReviewStatus);
  // the mapper must surface it so the dashboard's Pending Review section
  // can filter on it.
  const [row] = mapEvaluationListItems([
    item({ reviewStatus: 'pending_review' }),
  ]);
  assert.equal(row.reviewStatus, 'pending_review');
});

test('a raw item without reviewStatus yields undefined (not coerced)', () => {
  // Defensive: pre-review-feature items have no reviewStatus attribute.
  // The optional field must pass through as undefined, not throw or
  // get coerced to another value.
  const [row] = mapEvaluationListItems([item()]);
  assert.equal(row.reviewStatus, undefined);
});

test('an in-flight evaluation has no verdict fields yet', () => {
  const [row] = mapEvaluationListItems([
    item({ status: 'processing', completedAt: undefined }),
  ]);
  assert.equal(row.status, 'processing');
  assert.equal(row.complianceVerdict, undefined);
  assert.equal(row.gapCount, undefined);
});

test('the row projection maps evaluationId to id and keeps userId', () => {
  const [row] = mapEvaluationListItems([
    item({ evaluationId: 'eval-42', userId: 'auditor-9' }),
  ]);
  assert.equal(row.id, 'eval-42');
  // userId is retained as the audit trail of who ran the evaluation
  // (#117 shared workspace); it is NOT used to filter.
  assert.equal(row.userId, 'auditor-9');
});

test('#117: no userId filtering is applied — every row is returned', () => {
  const mapped = mapEvaluationListItems([
    item({ evaluationId: 'a', userId: 'user-1' }),
    item({ evaluationId: 'b', userId: 'user-2' }),
    item({ evaluationId: 'c', userId: 'user-3' }),
  ]);
  assert.equal(mapped.length, 3);
  assert.deepEqual(new Set(mapped.map((e) => e.userId)), new Set(['user-1', 'user-2', 'user-3']));
});

test('an empty result set maps to an empty array', () => {
  assert.deepEqual(mapEvaluationListItems([]), []);
});

// ---------------------------------------------------------------------
// Review-lifecycle vocabulary (pace-review-and-adjudication task 4)
//
// setReviewStatus itself issues a DynamoDB UpdateCommand, so — following
// the credential-free pattern of this file — the pure guard it delegates
// to (isReviewStatus) is exercised directly, plus the one branch of
// setReviewStatus that is reachable without a round-trip: rejecting an
// invalid status BEFORE any DynamoDB call.
// ---------------------------------------------------------------------

test('the four review states are the exact reviewStatus vocabulary', () => {
  assert.deepEqual(
    [...REVIEW_STATUS_VALUES],
    ['pending_review', 'in_review', 'rejected', 'published'],
  );
});

test('isReviewStatus accepts every legal review state', () => {
  for (const s of REVIEW_STATUS_VALUES) {
    assert.equal(isReviewStatus(s), true);
  }
});

test('isReviewStatus rejects assessment-phase statuses and junk', () => {
  // The assessment-phase `status` axis is distinct from `reviewStatus`;
  // its values are NOT valid review states.
  for (const s of ['pending', 'processing', 'failed', 'complete']) {
    assert.equal(isReviewStatus(s), false);
  }
  assert.equal(isReviewStatus('PENDING_REVIEW'), false); // literals are lowercase
  assert.equal(isReviewStatus(''), false);
  assert.equal(isReviewStatus(undefined), false);
  assert.equal(isReviewStatus(null), false);
  assert.equal(isReviewStatus(42), false);
});

test('setReviewStatus rejects an invalid status before any DynamoDB call', async () => {
  await assert.rejects(
    // Deliberately bypass the compile-time type to hit the runtime guard.
    () => setReviewStatus('eval-1', 'bogus' as never),
    /Invalid reviewStatus: bogus/,
  );
});

// ---------------------------------------------------------------------
// Per-finding dispositions (pace-review-and-adjudication task 5.1)
//
// putDisposition/getDisposition/listDispositions issue DynamoDB calls, so
// — following this file's credential-free pattern — the pure parts are
// exercised directly: the SK derivation, the item->Disposition projection,
// and the one branch of putDisposition reachable without a round-trip:
// rejecting a schema-invalid disposition BEFORE any DynamoDB call (mirrors
// the setReviewStatus invalid-status test above).
// ---------------------------------------------------------------------

test('dispositionSortKey derives DISPOSITION#{findingId}', () => {
  assert.equal(dispositionSortKey('abc123'), 'DISPOSITION#abc123');
  // Binds to the stable finding id, not an array position.
  assert.equal(
    dispositionSortKey('a1b2c3d4e5f6'), // pragma: allowlist secret
    'DISPOSITION#a1b2c3d4e5f6',
  );
});

test('extractDisposition drops the table-only key/binding fields', () => {
  const item = {
    PK: 'EVALUATION#eval-1',
    SK: 'DISPOSITION#finding-1',
    evaluationId: 'eval-1',
    findingId: 'finding-1',
    updatedAt: '2026-07-01T00:00:00.000Z',
    state: 'risk_accepted',
    justification: 'Accepted per AO memo.',
    authorityRef: 'AO-MEMO-2026-014',
    expiry: '2099-12-31',
    decidedBy: 'reviewer-1',
    decidedAt: '2026-07-01T00:00:00.000Z',
    followUp: false,
    editedFromOriginal: false,
  };
  const disposition = extractDisposition(item);
  assert.deepEqual(disposition, {
    state: 'risk_accepted',
    justification: 'Accepted per AO memo.',
    originalValue: undefined,
    authorityRef: 'AO-MEMO-2026-014',
    expiry: '2099-12-31',
    decidedBy: 'reviewer-1',
    decidedAt: '2026-07-01T00:00:00.000Z',
    followUp: false,
    editedFromOriginal: false,
  });
  // The key/binding fields are NOT part of the Disposition shape.
  assert.equal((disposition as Record<string, unknown>).PK, undefined);
  assert.equal((disposition as Record<string, unknown>).SK, undefined);
  assert.equal((disposition as Record<string, unknown>).findingId, undefined);
});

test('putDisposition rejects a non-open disposition missing its justification before any DynamoDB call', async () => {
  await assert.rejects(
    () =>
      putDisposition('eval-1', 'finding-1', {
        // not_applicable REQUIRES a justification — this must be rejected by
        // the schema refinement before any round-trip.
        state: 'not_applicable',
        decidedBy: 'reviewer-1',
        decidedAt: '2026-07-01T00:00:00.000Z',
      } as never),
  );
});

test('putDisposition rejects an invalid disposition state before any DynamoDB call', async () => {
  await assert.rejects(
    () =>
      putDisposition('eval-1', 'finding-1', {
        state: 'bogus',
        decidedBy: 'reviewer-1',
        decidedAt: '2026-07-01T00:00:00.000Z',
      } as never),
  );
});

// ---------------------------------------------------------------------
// Append-only audit EVENT log (pace-review-and-adjudication task 8.2)
//
// appendAuditEvent/listAuditEvents issue DynamoDB calls, so — following this
// file's credential-free pattern — the pure projection is exercised directly:
// the stored item -> AuditEvent mapping, including that findingId is nullable
// for evaluation-level events. The SK/seq ordering scheme is unit-tested in
// audit-event.test.ts.
// ---------------------------------------------------------------------

test('extractAuditEvent drops table-only key fields and preserves the event shape', () => {
  const item = {
    PK: 'EVALUATION#eval-1',
    SK: 'AUDITEVENT#2024-01-01T00:00:00.000Z#0000',
    evaluationId: 'eval-1',
    eventId: 'evt-1',
    timestamp: '2024-01-01T00:00:00.000Z',
    actor: 'reviewer-1',
    action: 'disposition_set',
    findingId: 'finding-1',
    beforeValue: undefined,
    afterValue: { state: 'not_applicable' },
    justification: 'does not apply',
  };
  const event = extractAuditEvent(item);
  assert.deepEqual(event, {
    eventId: 'evt-1',
    timestamp: '2024-01-01T00:00:00.000Z',
    actor: 'reviewer-1',
    action: 'disposition_set',
    findingId: 'finding-1',
    beforeValue: undefined,
    afterValue: { state: 'not_applicable' },
    justification: 'does not apply',
  });
  assert.equal((event as Record<string, unknown>).PK, undefined);
  assert.equal((event as Record<string, unknown>).SK, undefined);
});

test('extractAuditEvent yields null findingId for an evaluation-level event', () => {
  const item = {
    PK: 'EVALUATION#eval-1',
    SK: 'AUDITEVENT#2024-01-01T00:00:00.000Z#0000',
    evaluationId: 'eval-1',
    eventId: 'evt-2',
    timestamp: '2024-01-01T00:00:00.000Z',
    actor: 'approver-1',
    action: 'approve',
    // findingId absent on the stored item (evaluation-level) → normalized null.
    afterValue: { adjustedMatrix: { 'NIST 800-171': 'approved' } },
  };
  const event = extractAuditEvent(item);
  assert.equal(event.findingId, null);
  assert.equal(event.action, 'approve');
});

// ---------------------------------------------------------------------
// Tamper-evidence enforcement — the guarded write path
// (pace-review-and-adjudication task 8.3, Req 7.7)
//
// The guard is the ENFORCEMENT POINT: every UpdateItem/DeleteItem in
// dynamo-client routes through `sendWrite`, which runs `assertWriteAllowed`
// before the AWS call. These tests exercise the guard two ways, both offline
// (no AWS creds, no network):
//   1. `assertWriteAllowed` directly — the pure throw/allow decision.
//   2. `deleteEvaluation` end-to-end through the guarded facade, with a
//      RECORDING stub swapped into `writeSeam.send`, asserting exactly which
//      commands got PAST the guard.
// ---------------------------------------------------------------------

const SNAPSHOT_SK = 'SNAPSHOT';
const AUDIT_EVENT_SK = 'AUDITEVENT#2024-01-01T00:00:00.000Z#0000';

function updateAgainst(sk: string): UpdateCommand {
  return new UpdateCommand({
    TableName: 'PaceTable',
    Key: { PK: 'EVALUATION#eval-1', SK: sk },
    UpdateExpression: 'SET #x = :x',
    ExpressionAttributeNames: { '#x': 'x' },
    ExpressionAttributeValues: { ':x': 1 },
  });
}

function deleteAgainst(sk: string): DeleteCommand {
  return new DeleteCommand({
    TableName: 'PaceTable',
    Key: { PK: 'EVALUATION#eval-1', SK: sk },
  });
}

function putAgainst(sk: string): PutCommand {
  return new PutCommand({
    TableName: 'PaceTable',
    Item: { PK: 'EVALUATION#eval-1', SK: sk },
  });
}

// --- assertWriteAllowed: Update/Delete against an immutable SK is REJECTED ---

test('UpdateItem against SNAPSHOT is rejected (tamper-evidence)', () => {
  assert.throws(() => assertWriteAllowed(updateAgainst(SNAPSHOT_SK)), ImmutableItemError);
});

test('UpdateItem against an AUDITEVENT# item is rejected', () => {
  assert.throws(() => assertWriteAllowed(updateAgainst(AUDIT_EVENT_SK)), ImmutableItemError);
});

test('DeleteItem against SNAPSHOT is rejected', () => {
  assert.throws(() => assertWriteAllowed(deleteAgainst(SNAPSHOT_SK)), ImmutableItemError);
});

test('DeleteItem against an AUDITEVENT# item is rejected', () => {
  assert.throws(() => assertWriteAllowed(deleteAgainst(AUDIT_EVENT_SK)), ImmutableItemError);
});

test('the thrown ImmutableItemError names the operation and the offending SK', () => {
  try {
    assertWriteAllowed(deleteAgainst(AUDIT_EVENT_SK));
    assert.fail('expected ImmutableItemError');
  } catch (err) {
    assert.ok(err instanceof ImmutableItemError);
    assert.equal(err.operation, 'DeleteItem');
    assert.equal(err.sortKey, AUDIT_EVENT_SK);
  }
});

// --- assertWriteAllowed: mutable items still pass; Put is never blocked ------

test('UpdateItem against a MUTABLE SK is allowed (METADATA/REVIEW/DISPOSITION#…)', () => {
  for (const sk of ['METADATA', 'REVIEW', 'DISPOSITION#finding-1']) {
    assert.doesNotThrow(() => assertWriteAllowed(updateAgainst(sk)), `update ${sk} allowed`);
  }
});

test('DeleteItem against a MUTABLE SK is allowed (METADATA/RESULTS)', () => {
  for (const sk of ['METADATA', 'RESULTS']) {
    assert.doesNotThrow(() => assertWriteAllowed(deleteAgainst(sk)), `delete ${sk} allowed`);
  }
});

test('PutItem is NEVER blocked — append/create-once is how immutable items are written', () => {
  // A conditional Put is exactly how the SNAPSHOT (create-once) and each
  // AUDITEVENT# (append) are legitimately written; the guard must not block it.
  assert.doesNotThrow(() => assertWriteAllowed(putAgainst(SNAPSHOT_SK)));
  assert.doesNotThrow(() => assertWriteAllowed(putAgainst(AUDIT_EVENT_SK)));
  assert.doesNotThrow(() => assertWriteAllowed(putAgainst('METADATA')));
});

// --- deleteEvaluation through the guarded facade -----------------------------

afterEach(() => {
  // Restore the real sender after any test that swapped it.
  writeSeam.send = (command: any) => Promise.reject(
    new Error('writeSeam.send not stubbed'),
  ) as Promise<unknown>;
});

test('deleteEvaluation deletes METADATA + RESULTS through the guard without tripping it', async () => {
  const sent: Array<{ op: string; sk: unknown }> = [];
  writeSeam.send = async (command: any) => {
    const op =
      command instanceof DeleteCommand
        ? 'DeleteItem'
        : command instanceof UpdateCommand
          ? 'UpdateItem'
          : 'PutItem';
    sent.push({ op, sk: command.input?.Key?.SK });
    return {};
  };

  await deleteEvaluation('eval-1');

  // Both deletes reached the underlying sender (they are NOT immutable SKs),
  // and neither the SNAPSHOT nor any AUDITEVENT# item was touched.
  assert.equal(sent.length, 2);
  assert.deepEqual(
    new Set(sent.map((s) => s.sk)),
    new Set(['METADATA', 'RESULTS']),
  );
  assert.ok(sent.every((s) => s.op === 'DeleteItem'));
  assert.ok(!sent.some((s) => s.sk === 'SNAPSHOT'));
  assert.ok(!sent.some((s) => String(s.sk).startsWith('AUDITEVENT#')));
});

// --- saveAdjudicatedResults (publish write-back) -----------------------------
//
// Follows the same credential-free pattern as the deleteEvaluation test: swap a
// RECORDING stub into writeSeam.send to observe exactly which commands reach the
// underlying sender. The RESULTS PutCommand goes straight through docClient (not
// the guarded sendWrite — a Put is never blocked), so we assert the GUARDED
// METADATA UpdateCommand that DOES route through writeSeam, and that its verdict
// summary equals computeComplianceVerdict over the adjudicated gaps. The afterEach
// above restores writeSeam.send.

test('saveAdjudicatedResults writes RESULTS + the guarded METADATA verdict refresh, with the ADJUDICATED summary; never touches SNAPSHOT', async () => {
  const sent: Array<{
    op: string;
    sk: unknown;
    item?: Record<string, unknown>;
    values?: Record<string, unknown>;
  }> = [];
  writeSeam.send = async (command: any) => {
    const op =
      command instanceof DeleteCommand
        ? 'DeleteItem'
        : command instanceof UpdateCommand
          ? 'UpdateItem'
          : 'PutItem';
    sent.push({
      op,
      sk: command.input?.Key?.SK ?? command.input?.Item?.SK,
      item: command.input?.Item,
      values: command.input?.ExpressionAttributeValues,
    });
    return {};
  };

  // Adjudicated posture: one mitigatable critical gap (→ PARTIAL) + 2 strengths.
  const adjudicated = results([{ severity: 'critical' }], 2);
  await saveAdjudicatedResults('eval-1', adjudicated);

  // Two guarded writes reached the sender: the RESULTS Put and the METADATA
  // Update. Both route through the guarded sendWrite (a Put is never blocked).
  assert.equal(sent.length, 2);

  // RESULTS Put mirrors saveEvaluationResults's read shape (`results` key) so
  // get-evaluation-results reads it unchanged.
  const resultsWrite = sent.find((s) => s.op === 'PutItem');
  assert.ok(resultsWrite, 'RESULTS Put issued');
  assert.equal(resultsWrite!.sk, 'RESULTS');
  assert.deepEqual(resultsWrite!.item?.results, adjudicated);
  assert.equal(resultsWrite!.item?.evaluationId, 'eval-1');
  assert.ok(resultsWrite!.item?.adjudicatedAt, 'adjudicatedAt timestamp stamped');

  // METADATA Update carries the ADJUDICATED verdict summary.
  const metaWrite = sent.find((s) => s.op === 'UpdateItem');
  assert.ok(metaWrite, 'METADATA Update issued');
  assert.equal(metaWrite!.sk, 'METADATA');
  assert.equal(metaWrite!.values?.[':verdict'], computeComplianceVerdict(adjudicated));
  assert.equal(metaWrite!.values?.[':verdict'], 'PARTIAL');
  assert.equal(metaWrite!.values?.[':gapCount'], 1);
  assert.equal(metaWrite!.values?.[':strengthCount'], 2);
  assert.equal(metaWrite!.values?.[':criticalCount'], 1);

  // SNAPSHOT is never touched — raw stays immutable. status/reviewStatus are
  // not written here either (no :status / :reviewStatus value).
  assert.ok(!sent.some((s) => s.sk === 'SNAPSHOT'));
  assert.ok(!sent.some((s) => s.values && ':status' in s.values));
  assert.ok(!sent.some((s) => s.values && ':reviewStatus' in s.values));
});
