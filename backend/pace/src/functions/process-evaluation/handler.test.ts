/**
 * Assessment worker (phase 1) handler tests.
 * pace-review-and-adjudication task 1.3, Requirements 1.2 and 1.5.
 *
 * These run OFFLINE via the exported `deps` seam (!22 convention — no
 * module mocking). No AWS credentials or network are needed: every
 * boundary (Bedrock, DynamoDB, S3 policy fetch) is stubbed on `deps`.
 *
 * The handler module validates DOCUMENTS_BUCKET and builds S3/Bedrock
 * clients AT IMPORT TIME (it throws without the env var), so env is set
 * before the dynamic import below — same pattern as sanitize.test.ts.
 */
import { test, describe, beforeEach } from 'node:test';
import assert from 'node:assert/strict';

process.env.DOCUMENTS_BUCKET ||= 'test-policy-bucket';
process.env.AWS_REGION ||= 'us-east-1';

import type { AnalysisOutput } from '../../lib/analysis-schema.js';

const { handler, deps } = await import('./handler.js');

/** Snapshot/restore a deps object around each test. */
function snapshot<T extends object>(obj: T): () => void {
  const orig = { ...obj };
  return () => Object.assign(obj, orig);
}

const EVENT = {
  evaluationId: 'eval-123',
  userId: 'user-abc',
  serviceName: 'Amazon S3',
  policyIds: ['pol-1'],
};

/** A minimal, phase-1-shaped assessment result (no remediation). */
function assessmentResult(): AnalysisOutput {
  return {
    frameworkVerdicts: [
      {
        framework: 'NIST 800-171',
        verdict: 'conditionally_approved',
        gapCount: 1,
        mitigatableCount: 1,
        hardStopCount: 0,
        summary: 'S3 is usable with CMK encryption configured.',
      },
    ],
    gaps: [
      {
        dimension: 'Encryption at rest',
        finding: 'The bucket does not enforce a customer-managed KMS key.',
        policyCitation: 'NIST 800-171 3.13.10 - Key Management',
        framework: 'NIST 800-171',
        severity: 'medium',
        isMitigatable: true,
      },
    ],
    strengths: [],
    costOptimizations: [],
    roiAnalysis: {
      remediationCost: 'low',
      riskReduction: 'high',
      productivityGains: 'moderate',
      timeToValue: 'days',
    },
    frameworkOverlap: [],
  };
}

/**
 * Wire deps so a normal assessment run succeeds offline. Returns the
 * mutable counters/captures the tests assert over.
 */
function wireNormalRun() {
  const calls = {
    invokeStructuredAnalysis: 0,
    saveEvaluationResults: 0,
    writeOriginalSnapshot: 0,
    reviewStatusUpdates: [] as string[],
    statusUpdates: [] as Array<{ status: string; stage: string }>,
    auditActions: [] as string[],
  };

  deps.getEvaluationStatus = (async () => null) as never;
  deps.listPolicies = (async () => [
    { name: 'NIST 800-171', framework: 'NIST 800-171', s3Key: 'policies/nist.md' },
  ]) as never;
  // Stub the S3 boundary via the deps seam so the run is fully offline.
  deps.fetchPolicyContent = (async () => 'NIST 800-171 control text.') as never;
  deps.invokeStructuredAnalysis = (async () => {
    calls.invokeStructuredAnalysis += 1;
    return assessmentResult();
  }) as never;
  deps.saveEvaluationResults = (async () => {
    calls.saveEvaluationResults += 1;
  }) as never;
  deps.writeOriginalSnapshot = (async () => {
    calls.writeOriginalSnapshot += 1;
  }) as never;
  deps.setReviewStatus = (async (_id: string, reviewStatus: string) => {
    calls.reviewStatusUpdates.push(reviewStatus);
  }) as never;
  deps.updateEvaluationStatus = (async (
    _id: string,
    status: string,
    stage: string
  ) => {
    calls.statusUpdates.push({ status, stage });
  }) as never;
  deps.recordAuditEntry = (async (_userId: string, action: string) => {
    calls.auditActions.push(action);
  }) as never;

  return calls;
}

describe('assessment worker — review-lifecycle (task 1.3)', () => {
  let restore: () => void;

  beforeEach(() => {
    restore?.();
    restore = snapshot(deps);
  });

  test('normal run: exactly one Bedrock call, saves results, lands in pending_review, never publishes', async () => {
    const calls = wireNormalRun();

    // publishValidatedService is not part of this handler's deps anymore.
    // Assert the seam does not carry it (proves the assessment path can
    // no longer publish — publication moved behind approval, task 10).
    assert.equal(
      Object.prototype.hasOwnProperty.call(deps, 'publishValidatedService'),
      false
    );

    // Architecture guard (task 10, Req 9.1): the assessment handler SOURCE
    // does not even import the publisher — publication is reachable ONLY from
    // the approval path. Read the source directly (offline, no AWS) and assert
    // there is no import of the publisher module. This locks the single-call-
    // site invariant against a regression that re-wires publish into assess.
    // npm test runs from backend/pace, so resolve the source from cwd.
    const { readFile } = await import('node:fs/promises');
    const path = await import('node:path');
    const handlerSrc = await readFile(
      path.resolve(process.cwd(), 'src/functions/process-evaluation/handler.ts'),
      'utf8'
    );
    assert.equal(
      /validated-service-publisher/.test(handlerSrc),
      false,
      'the assessment handler must not import the publisher — publish is approval-only'
    );

    await handler(EVENT);

    // Req 1.5: the assessment path makes exactly ONE structured Bedrock
    // call. (Internal schema/truncation re-prompts are per-call retries,
    // not additional logical calls; the remediation phase is the SECOND
    // call, made later on approval.)
    assert.equal(calls.invokeStructuredAnalysis, 1);

    // Results are persisted.
    assert.equal(calls.saveEvaluationResults, 1);

    // Task 4 / Req 4.2: the immutable original snapshot is written exactly
    // once on the normal path (before the evaluation can be reviewed/edited).
    assert.equal(calls.writeOriginalSnapshot, 1);

    // Task 4 / Req 4.1: the SEPARATE reviewStatus axis lands in
    // 'pending_review' — the review lifecycle's entry state.
    assert.deepEqual(calls.reviewStatusUpdates, ['pending_review']);

    // Req 1.2: the FINAL status write is 'pending_review', not 'complete'.
    const finalStatus = calls.statusUpdates.at(-1)?.status;
    assert.equal(finalStatus, 'pending_review');
    // No status write claims completion/publication.
    assert.equal(
      calls.statusUpdates.some((u) => u.status === 'complete'),
      false
    );

    // Audit trail preserved, but the action reflects "entered review",
    // not "published/complete".
    assert.ok(calls.auditActions.includes('evaluation_pending_review'));
    assert.equal(calls.auditActions.includes('evaluation_completed'), false);
  });

  test('duplicate delivery of a pending_review evaluation is a clean no-op (no second Bedrock call, no publish)', async () => {
    const calls = wireNormalRun();
    let suppressed = false;
    deps.getEvaluationStatus = (async () => ({
      status: 'pending_review',
      currentStage: 'Awaiting review',
    })) as never;
    deps.logSuppression = (() => {
      suppressed = true;
    }) as never;

    await handler(EVENT);

    assert.equal(suppressed, true);
    assert.equal(calls.invokeStructuredAnalysis, 0);
    assert.equal(calls.saveEvaluationResults, 0);
    assert.equal(calls.statusUpdates.length, 0);
    // Task 4: a suppressed duplicate must NOT rewrite the immutable
    // snapshot (belt-and-suspenders alongside the write-once conditional
    // put in writeOriginalSnapshot itself).
    assert.equal(calls.writeOriginalSnapshot, 0);
    assert.equal(calls.reviewStatusUpdates.length, 0);
  });

  test('duplicate delivery of a legacy complete evaluation is suppressed (no republish tail)', async () => {
    const calls = wireNormalRun();
    let suppressed = false;
    deps.getEvaluationStatus = (async () => ({
      status: 'complete',
      currentStage: 'done',
    })) as never;
    deps.logSuppression = (() => {
      suppressed = true;
    }) as never;

    await handler(EVENT);

    assert.equal(suppressed, true);
    assert.equal(calls.invokeStructuredAnalysis, 0);
    assert.equal(calls.saveEvaluationResults, 0);
    assert.equal(calls.writeOriginalSnapshot, 0);
  });

  test('duplicate delivery of a failed evaluation is suppressed', async () => {
    const calls = wireNormalRun();
    let suppressed = false;
    deps.getEvaluationStatus = (async () => ({
      status: 'failed',
      currentStage: 'error',
    })) as never;
    deps.logSuppression = (() => {
      suppressed = true;
    }) as never;

    await handler(EVENT);

    assert.equal(suppressed, true);
    assert.equal(calls.invokeStructuredAnalysis, 0);
    assert.equal(calls.writeOriginalSnapshot, 0);
  });

  test('failure path still sets status to failed and enters no review state', async () => {
    const calls = wireNormalRun();
    // No policies available -> handler throws internally -> 'failed'.
    deps.listPolicies = (async () => []) as never;

    await handler(EVENT);

    const finalStatus = calls.statusUpdates.at(-1)?.status;
    assert.equal(finalStatus, 'failed');
    assert.equal(
      calls.statusUpdates.some((u) => u.status === 'pending_review'),
      false
    );
    // Never reached the Bedrock analysis call.
    assert.equal(calls.invokeStructuredAnalysis, 0);
    // A failed assessment writes no snapshot and enters no review state.
    assert.equal(calls.writeOriginalSnapshot, 0);
    assert.equal(calls.reviewStatusUpdates.length, 0);
  });
});
