/**
 * Tests for GET /evaluations/{id}/audit-trail — the portable audit-trail export
 * (pace-review-and-adjudication task 8.5, Requirement 7.8).
 *
 * Offline via the `deps` seam (`!22` convention): the handler's dynamo
 * dependencies are overwritten with in-memory stubs, no AWS call. Verifies the
 * 401/400/404 error shape and that a 200 returns a single artifact carrying ALL
 * FOUR layers (originalSnapshot, auditEvents in order, dispositions with
 * justifications/authorities, and verdicts.raw + verdicts.adjusted), the
 * review-session summary, and the override headline when present.
 */

import { test } from 'node:test';
import assert from 'node:assert/strict';
import type { APIGatewayProxyEvent } from 'aws-lambda';
import type { AnalysisOutput, Disposition } from '../../lib/analysis-schema.js';
import type { AuditEvent } from '../../lib/audit-event.js';
import type {
  DispositionRecord,
  ReviewSession,
} from '../../lib/dynamo-client.js';
import { deriveFindingId } from '../../lib/finding-id.js';
import { REVIEWER_GROUP } from '../../lib/auth-claims.js';
import { handler, deps } from './handler.js';

// --- fixtures --------------------------------------------------------------

// A: a legitimate hard stop (non-mitigatable high) left `open` — stays flagged.
const GAP_A = (() => {
  const f = {
    dimension: 'Access Control',
    finding: 'A legitimate hard stop under framework A.',
    policyCitation: 'A-1',
    framework: 'A',
    severity: 'high' as const,
    isMitigatable: false,
  };
  return { ...f, findingId: deriveFindingId(f) };
})();

// B: a gap dismissed on review — drops out of the adjusted verdict.
const GAP_B = (() => {
  const f = {
    dimension: 'Encryption',
    finding: 'An incorrect gap under framework B to be dismissed.',
    policyCitation: 'B-1',
    framework: 'B',
    severity: 'high' as const,
    isMitigatable: true,
  };
  return { ...f, findingId: deriveFindingId(f) };
})();

// C: an inapplicable gap marked N/A with a risk-acceptance authority + expiry.
const GAP_C = (() => {
  const f = {
    dimension: 'Logging',
    finding: 'An inapplicable gap under framework C.',
    policyCitation: 'C-1',
    framework: 'C',
    severity: 'critical' as const,
    isMitigatable: false,
  };
  return { ...f, findingId: deriveFindingId(f) };
})();

function analysisOutput(gaps: any[]): AnalysisOutput {
  return {
    frameworkVerdicts: [],
    gaps,
    strengths: [],
    costOptimizations: [],
    roiAnalysis: {
      remediationCost: '',
      riskReduction: '',
      productivityGains: '',
      timeToValue: '',
    },
    frameworkOverlap: [],
  } as unknown as AnalysisOutput;
}

const OPEN_DISP: Disposition = {
  state: 'open',
  decidedBy: 'reviewer-1',
  decidedAt: '2025-01-01T00:00:00.000Z',
  followUp: false,
  editedFromOriginal: false,
};

const DISMISSED_DISP: Disposition = {
  state: 'dismissed',
  justification: 'False positive — control is present.',
  decidedBy: 'reviewer-1',
  decidedAt: '2025-01-01T00:05:00.000Z',
  followUp: false,
  editedFromOriginal: false,
};

// risk_accepted with an authority reference + expiry (Req 7.3 / 7.8).
const RISK_ACCEPTED_DISP: Disposition = {
  state: 'risk_accepted',
  justification: 'Accepted by the AO for the pilot window.',
  authorityRef: 'AO-MEMO-2025-014',
  expiry: '2099-12-31',
  decidedBy: 'approver-9',
  decidedAt: '2025-01-01T00:10:00.000Z',
  followUp: false,
  editedFromOriginal: false,
};

const DISPOSITIONS: DispositionRecord[] = [
  { findingId: GAP_A.findingId, disposition: OPEN_DISP },
  { findingId: GAP_B.findingId, disposition: DISMISSED_DISP },
  { findingId: GAP_C.findingId, disposition: RISK_ACCEPTED_DISP },
];

// A chronological event log (oldest first, as listAuditEvents returns).
const AUDIT_EVENTS: AuditEvent[] = [
  {
    eventId: 'e1',
    timestamp: '2025-01-01T00:05:00.000Z',
    actor: 'reviewer-1',
    action: 'disposition_set',
    findingId: GAP_B.findingId,
    afterValue: { state: 'dismissed' },
  },
  {
    eventId: 'e2',
    timestamp: '2025-01-01T00:10:00.000Z',
    actor: 'approver-9',
    action: 'disposition_set',
    findingId: GAP_C.findingId,
    afterValue: { state: 'risk_accepted' },
  },
  {
    eventId: 'e3',
    timestamp: '2025-01-01T00:15:00.000Z',
    actor: 'approver-9',
    action: 'approve',
    findingId: null,
  },
];

const SESSION: ReviewSession = {
  reviewer: 'reviewer-1',
  approver: 'approver-9',
  startedAt: '2025-01-01T00:00:00.000Z',
  approvedAt: '2025-01-01T00:15:00.000Z',
  notes: [{ note: 'Reviewed with the service team.', author: 'reviewer-1', at: '2025-01-01T00:12:00.000Z' }],
};

function makeEvent(opts: {
  sub?: string;
  evaluationId?: string;
  // Defaults to the reviewer group so an authenticated caller is authorized;
  // override to a non-reviewer set to exercise the 403 gate.
  groups?: string[];
}): APIGatewayProxyEvent {
  return {
    httpMethod: 'GET',
    path: '/api/pace/evaluations/eval-1/audit-trail',
    headers: { origin: 'http://localhost:5173' },
    pathParameters: {
      evaluationId: opts.evaluationId ?? 'eval-1',
    },
    requestContext: {
      authorizer:
        opts.sub === undefined
          ? undefined
          : {
              jwt: {
                claims: {
                  sub: opts.sub,
                  'cognito:groups': opts.groups ?? [REVIEWER_GROUP],
                },
              },
            },
    },
  } as unknown as APIGatewayProxyEvent;
}

function stubHappyDeps() {
  deps.getEvaluationStatus = async () =>
    ({
      status: 'complete',
      currentStage: 'Assessment completed',
      serviceName: 'Amazon S3',
      createdAt: '2025-01-01T00:00:00.000Z',
      userId: 'runner-1',
      reviewStatus: 'published',
    }) as any;
  deps.getOriginalSnapshot = async () => analysisOutput([GAP_A, GAP_B, GAP_C]);
  deps.getEvaluationResults = async () => analysisOutput([GAP_A, GAP_B, GAP_C]);
  deps.listDispositions = async () => DISPOSITIONS.map((d) => ({ ...d }));
  deps.listAuditEvents = async () => AUDIT_EVENTS.map((e) => ({ ...e }));
  deps.getReviewSession = async () => ({ ...SESSION });
  deps.getReviewStatus = async () => 'in_review';
}

// --- AuthN -----------------------------------------------------------------

test('401 when no JWT user', async () => {
  stubHappyDeps();
  const res = await handler(makeEvent({}));
  assert.equal(res.statusCode, 401);
});

test('403 when the caller is not a reviewer (task 11, Req 10.1/10.3)', async () => {
  stubHappyDeps();
  const res = await handler(makeEvent({ sub: 'u1', groups: ['forge-pace-admin'] }));
  assert.equal(res.statusCode, 403);
});

// --- Path params -----------------------------------------------------------

test('400 when evaluationId path param is missing', async () => {
  stubHappyDeps();
  const event = makeEvent({ sub: 'u1' });
  (event.pathParameters as Record<string, string | undefined>).evaluationId = undefined;
  (event.pathParameters as Record<string, string | undefined>).id = undefined;
  const res = await handler(event);
  assert.equal(res.statusCode, 400);
});

// --- 404 -------------------------------------------------------------------

test('404 when the evaluation does not exist', async () => {
  stubHappyDeps();
  deps.getEvaluationStatus = async () => null;
  const res = await handler(makeEvent({ sub: 'u1' }));
  assert.equal(res.statusCode, 404);
});

// --- Happy path: the four-layer artifact -----------------------------------

test('200 returns a single artifact with ALL FOUR layers present', async () => {
  stubHappyDeps();
  const res = await handler(makeEvent({ sub: 'jwt-user' }));
  assert.equal(res.statusCode, 200);
  const body = JSON.parse(res.body);

  // Layer 1: the immutable original snapshot.
  assert.ok(body.originalSnapshot, 'originalSnapshot present');
  assert.equal(body.snapshotPresent, true);
  assert.equal(body.originalSnapshot.gaps.length, 3);

  // Layer 2: every audit event.
  assert.equal(body.auditEvents.length, 3);

  // Layer 3: the final dispositions.
  assert.equal(body.dispositions.length, 3);

  // Layer 4: BOTH verdict matrices.
  assert.ok(body.verdicts.raw, 'raw matrix present');
  assert.ok(body.verdicts.adjusted, 'adjusted matrix present');

  // Provenance / self-containment.
  assert.equal(body.evaluationId, 'eval-1');
  assert.equal(body.serviceName, 'Amazon S3');
  assert.equal(body.artifactType, 'pace-adjudication-trail');
  assert.equal(body.artifactVersion, 2);
  assert.equal(body.status, undefined);
  assert.deepEqual(body.assessment, {
    evaluatedBy: 'runner-1',
    status: 'complete',
    currentStage: 'Assessment completed',
    createdAt: '2025-01-01T00:00:00.000Z',
  });
});

test('200 audit events appear in chronological order', async () => {
  stubHappyDeps();
  const res = await handler(makeEvent({ sub: 'jwt-user' }));
  const body = JSON.parse(res.body);
  const times = body.auditEvents.map((e: AuditEvent) => e.timestamp);
  const sorted = [...times].sort();
  assert.deepEqual(times, sorted);
  // And the exact expected order.
  assert.deepEqual(
    body.auditEvents.map((e: AuditEvent) => e.eventId),
    ['e1', 'e2', 'e3']
  );
});

test('200 a risk_accepted disposition carries its justification, authorityRef and expiry', async () => {
  stubHappyDeps();
  const res = await handler(makeEvent({ sub: 'jwt-user' }));
  const body = JSON.parse(res.body);
  const risk = body.dispositions.find(
    (d: DispositionRecord) => d.disposition.state === 'risk_accepted'
  );
  assert.ok(risk, 'risk_accepted disposition present');
  assert.equal(risk.disposition.authorityRef, 'AO-MEMO-2025-014');
  assert.equal(risk.disposition.expiry, '2099-12-31');
  assert.equal(risk.disposition.justification, 'Accepted by the AO for the pilot window.');
  assert.equal(risk.disposition.decidedBy, 'approver-9');
});

test('200 adjusted verdict excludes dismissal but keeps accepted risk counted', async () => {
  stubHappyDeps();
  const res = await handler(makeEvent({ sub: 'jwt-user' }));
  const body = JSON.parse(res.body);
  const { raw, adjusted } = body.verdicts;

  // A: open both ways — legitimate hard stop stays flagged.
  assert.equal(raw.A, 'not_approved');
  assert.equal(adjusted.A, 'not_approved');

  // B: dismissed → drops out of adjusted (raw != adjusted).
  assert.equal(raw.B, 'conditionally_approved');
  assert.equal(adjusted.B, 'approved');
  assert.notEqual(raw.B, adjusted.B);

  // C: accepted risk remains an unmet hard stop, so raw and adjusted agree.
  assert.equal(raw.C, 'not_approved');
  assert.equal(adjusted.C, 'not_approved');
  assert.equal(raw.C, adjusted.C);
});

test('200 separates the runner assessment lifecycle from published review lifecycle', async () => {
  stubHappyDeps();
  deps.getReviewStatus = async () => 'published';
  const res = await handler(makeEvent({ sub: 'jwt-user' }));
  const body = JSON.parse(res.body);

  assert.equal(body.assessment.evaluatedBy, 'runner-1');
  assert.equal(body.assessment.status, 'complete');
  assert.equal(body.session.reviewer, 'reviewer-1');
  assert.equal(body.session.approver, 'approver-9');
  assert.equal(body.session.reviewStatus, 'published');
  assert.equal(body.session.terminalState, null);
});

test('200 carries the review-session summary (reviewer/approver/approvedAt)', async () => {
  stubHappyDeps();
  deps.getReviewStatus = async () => 'published';
  const res = await handler(makeEvent({ sub: 'jwt-user' }));
  const body = JSON.parse(res.body);
  assert.equal(body.session.reviewer, 'reviewer-1');
  assert.equal(body.session.approver, 'approver-9');
  assert.equal(body.session.approvedAt, '2025-01-01T00:15:00.000Z');
  assert.equal(body.session.reviewStatus, 'published');
  assert.equal(body.session.notes.length, 1);
});

test('200 includes the override headline when the session has one', async () => {
  stubHappyDeps();
  deps.getReviewSession = async () => ({
    ...SESSION,
    overrideVerdict: 'not_approved',
    overrideJustification: 'Residual risk unacceptable for prod.',
    overriddenBy: 'approver-9',
    overriddenAt: '2025-01-01T00:14:00.000Z',
    overrideRaw: { A: 'not_approved' },
    overrideAdjusted: { A: 'not_approved' },
  });
  const res = await handler(makeEvent({ sub: 'jwt-user' }));
  const body = JSON.parse(res.body);
  assert.ok(body.verdicts.override, 'override headline present');
  assert.equal(body.verdicts.override.verdict, 'not_approved');
  assert.equal(body.verdicts.override.justification, 'Residual risk unacceptable for prod.');
  assert.equal(body.verdicts.override.overriddenBy, 'approver-9');
});

test('200 override is null when the session has none', async () => {
  stubHappyDeps();
  const res = await handler(makeEvent({ sub: 'jwt-user' }));
  const body = JSON.parse(res.body);
  assert.equal(body.verdicts.override, null);
});

// --- Snapshot-absent (older eval) ------------------------------------------

test('200 snapshot-absent → originalSnapshot null, still returns the rest', async () => {
  stubHappyDeps();
  deps.getOriginalSnapshot = async () => null;
  const res = await handler(makeEvent({ sub: 'jwt-user' }));
  assert.equal(res.statusCode, 200);
  const body = JSON.parse(res.body);
  assert.equal(body.originalSnapshot, null);
  assert.equal(body.snapshotPresent, false);
  // The rest of the package is still present; raw falls back to working gaps.
  assert.equal(body.auditEvents.length, 3);
  assert.equal(body.dispositions.length, 3);
  assert.ok(body.verdicts.raw.A);
  assert.ok(body.verdicts.adjusted);
});

// --- No review session yet -------------------------------------------------

test('200 tolerates a missing review session (nulled summary, still 200)', async () => {
  stubHappyDeps();
  deps.getReviewSession = async () => null;
  const res = await handler(makeEvent({ sub: 'jwt-user' }));
  assert.equal(res.statusCode, 200);
  const body = JSON.parse(res.body);
  assert.equal(body.session.reviewer, null);
  assert.equal(body.session.approver, null);
  assert.equal(body.verdicts.override, null);
  assert.deepEqual(body.session.notes, []);
});
