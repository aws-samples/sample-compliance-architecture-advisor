/**
 * Approval gate + async-tail tests (pace-review-and-adjudication task 7.1,
 * Requirements 4.4 / 4.5 / 4.6 / 6.1 / 10.2; async-split fix #SPLIT).
 *
 * The approve flow is split into two exported functions:
 *   - `approveEvaluation` — the SYNCHRONOUS gate: load + ALL gates + record
 *     approver + `approve` audit event + reviewStatus->in_review. No
 *     remediation, no publish. This is the publish GATE — the single most
 *     security-sensitive path in the spec — so the gates are tested hard:
 *     undispositioned findings, unresolved follow-up flags, separation of
 *     duties, and missing justifications each BLOCK approval. On success it
 *     records the approver and lands at `in_review`.
 *   - `processApproval` — the ASYNC tail: remediate the open gaps, then publish
 *     the adjudicated posture. The fail-closed ORDER (remediation BEFORE
 *     publish; publish only after remediation success), remediation called with
 *     ONLY the open gaps, publish receiving the ADJUDICATED posture (surviving
 *     findings + adjusted verdict, not the raw snapshot), the flip to
 *     `published`, the terminal posture, and idempotent re-delivery are all
 *     asserted here. A remediation failure leaves the evaluation UNpublished
 *     with its adjudication retained.
 *
 * Runs OFFLINE: every boundary (Bedrock via runRemediationPhase, S3 publish,
 * DynamoDB) is stubbed on the exported `deps` seam (!22 — no module mocking).
 * No AWS credentials or network.
 */
import { test, describe, beforeEach } from 'node:test';
import assert from 'node:assert/strict';

// approval.ts transitively imports process-evaluation/handler (via
// remediate-evaluation/handler for sanitizeUntrusted), which throws at module
// load if DOCUMENTS_BUCKET is unset. Set env BEFORE the dynamic import.
process.env.DOCUMENTS_BUCKET ||= 'test-bucket';
process.env.AWS_REGION ||= 'us-east-1';

import type { AnalysisOutput, Disposition } from './analysis-schema.js';

const approval = await import('./approval.js');
const {
  approveEvaluation,
  processApproval,
  buildAdjudicatedGaps,
  buildAdjudicatedExclusions,
  EvaluationNotFoundError,
  EvaluationResultsNotFoundError,
  UndispositionedFindingsError,
  UnresolvedFollowUpError,
  MissingJustificationError,
  ExpiredRiskAcceptanceError,
  SeparationOfDutiesError,
  NotReviewerError,
  InvalidApprovalStateError,
  RemediationFailedError,
  deps,
} = approval;
const { REVIEWER_GROUP } = await import('./auth-claims.js');

/** Snapshot/restore the deps object around each test. */
function snapshot<T extends object>(obj: T): () => void {
  const orig = { ...obj };
  return () => Object.assign(obj, orig);
}

const RUNNER = 'runner-sub-123';
const APPROVER = 'approver-sub-456';
// The approver's VERIFIED Cognito groups, as the handler would pass them from
// the JWT authorizer claims. Includes the reviewer group so the Req-10.1 gate
// is satisfied for the happy-path/SoD tests. NEVER a client-supplied value.
const REVIEWER_GROUPS = [REVIEWER_GROUP];

function gap(over: Partial<AnalysisOutput['gaps'][number]> = {}) {
  return {
    dimension: 'Encryption at rest',
    finding: 'The bucket does not enforce a customer-managed KMS key.',
    policyCitation: 'NIST 800-171 3.13.10 - Key Management',
    framework: 'NIST 800-171',
    severity: 'high' as const,
    isMitigatable: true,
    ...over,
  };
}

function results(over: Partial<AnalysisOutput> = {}): AnalysisOutput {
  return {
    frameworkVerdicts: [],
    gaps: [gap()],
    strengths: [],
    costOptimizations: [],
    roiAnalysis: {
      remediationCost: '$0',
      riskReduction: 'high',
      productivityGains: 'n/a',
      timeToValue: '1 day',
    },
    frameworkOverlap: [],
    ...over,
  };
}

function disposition(over: Partial<Disposition> = {}): Disposition {
  return {
    state: 'open',
    decidedBy: APPROVER,
    decidedAt: '2024-01-01T00:00:00.000Z',
    followUp: false,
    editedFromOriginal: false,
    ...over,
  };
}

function remediationOutput() {
  return {
    gaps: [
      {
        dimension: 'Encryption at rest',
        finding: 'The bucket does not enforce a customer-managed KMS key.',
        policyCitation: 'NIST 800-171 3.13.10 - Key Management',
        framework: 'NIST 800-171',
        severity: 'high' as const,
        isMitigatable: true,
        remediation: {
          type: 'CloudFormation' as const,
          summary: 'Set the bucket encryption to aws:kms with a CMK.',
          code: 'BucketEncryption: {...}',
        },
      },
    ],
    remediationSteps: [
      {
        step: 1,
        action: 'Enable CMK encryption on the bucket.',
        priority: 'immediate' as const,
        estimatedEffort: '1 hour',
      },
    ],
  };
}

const PUBLISH_CONFIG = {
  bucket: 'b',
  prefix: 'validated-services/',
  kbId: '',
  dataSourceId: '',
};

/**
 * Wire a "happy path" set of deps and return the call-recorder so tests can
 * assert what was (and was not) called, and the order.
 */
function wire(overrides: Partial<typeof deps> = {}) {
  const calls: string[] = [];
  const rec = {
    calls,
    remediationArgs: undefined as unknown,
    publishArgs: undefined as any,
    statusWrites: [] as string[],
    approvalWrite: undefined as any,
    failedStatus: undefined as any,
    // Task 8: capture the audit events emitted + the terminal-posture write.
    auditEvents: [] as Array<Record<string, any>>,
    terminalPosture: undefined as any,
    // Publish write-back: capture the adjudicated output persisted to RESULTS.
    adjudicatedResults: undefined as any,
  };

  deps.getEvaluationStatus = async () => {
    calls.push('getEvaluationStatus');
    return {
      status: 'pending',
      currentStage: '',
      serviceName: 'Amazon S3',
      createdAt: '2024-01-01T00:00:00.000Z',
      userId: RUNNER,
    };
  };
  // Idempotency guard read for processApproval: default to NOT yet published
  // so the tail runs. Override to 'published' to exercise the no-op path.
  deps.getReviewStatus = async () => {
    calls.push('getReviewStatus');
    return 'in_review';
  };
  deps.getReviewSession = async () => {
    calls.push('getReviewSession');
    return {
      approver: APPROVER,
      approvedAt: '2024-02-02T00:00:00.000Z',
    };
  };
  deps.getEvaluationResults = async () => {
    calls.push('getEvaluationResults');
    return results();
  };
  deps.getOriginalSnapshot = async () => {
    calls.push('getOriginalSnapshot');
    // Snapshot mirrors the working results so the raw matrix is well-formed.
    return results();
  };
  deps.listDispositions = async () => {
    calls.push('listDispositions');
    // One finding, dispositioned open.
    const { deriveFindingId } = await import('./finding-id.js');
    return [{ findingId: deriveFindingId(gap()), disposition: disposition() }];
  };
  deps.writeReviewApproval = async (_id, approver, approvedAt) => {
    calls.push('writeReviewApproval');
    rec.approvalWrite = { approver, approvedAt };
  };
  deps.setReviewStatus = async (_id, status) => {
    calls.push(`setReviewStatus:${status}`);
    rec.statusWrites.push(status);
  };
  deps.updateEvaluationStatus = async (_id, status, stage) => {
    calls.push(`updateEvaluationStatus:${status}`);
    rec.failedStatus = { status, stage };
  };
  deps.runRemediationPhase = async (openGaps, serviceName) => {
    calls.push('runRemediationPhase');
    rec.remediationArgs = { openGaps, serviceName };
    return remediationOutput();
  };
  deps.publishValidatedService = async (opts) => {
    calls.push('publishValidatedService');
    rec.publishArgs = opts;
    return { s3Key: 'validated-services/amazon-s3.md', ingestionJobId: null };
  };
  // --- Task 8 deps: offline stubs (no AWS) ------------------------------
  deps.appendAuditEvent = async (_id, event) => {
    calls.push(`appendAuditEvent:${event.action}`);
    const { buildAuditEvent } = await import('./audit-event.js');
    const built = buildAuditEvent(event as any);
    rec.auditEvents.push(built);
    return built;
  };
  deps.writeTerminalPosture = async (_id, posture) => {
    calls.push(`writeTerminalPosture:${posture.state}`);
    rec.terminalPosture = posture;
  };
  // Publish write-back: persist the adjudicated posture back to RESULTS +
  // METADATA so the Results page reflects the adjudicated verdict.
  deps.saveAdjudicatedResults = async (_id, output) => {
    calls.push('saveAdjudicatedResults');
    rec.adjudicatedResults = output;
  };

  Object.assign(deps, overrides);
  return rec;
}

describe('approveEvaluation — gates (fail-closed)', () => {
  let restore: () => void;
  beforeEach(() => {
    restore = snapshot(deps);
    return () => restore();
  });

  test('404 when the evaluation does not exist', async () => {
    wire({ getEvaluationStatus: async () => null });
    await assert.rejects(
      () => approveEvaluation('e1', { actor: APPROVER, groups: REVIEWER_GROUPS }),
      EvaluationNotFoundError
    );
  });

  test('404 when the evaluation has no working results', async () => {
    wire({ getEvaluationResults: async () => null });
    await assert.rejects(
      () => approveEvaluation('e1', { actor: APPROVER, groups: REVIEWER_GROUPS }),
      EvaluationResultsNotFoundError
    );
  });

  test('BLOCKED when a finding is undispositioned — nothing recorded', async () => {
    const rec = wire({ listDispositions: async () => [] });
    await assert.rejects(
      () => approveEvaluation('e1', { actor: APPROVER, groups: REVIEWER_GROUPS }),
      UndispositionedFindingsError
    );
    assert.equal(rec.calls.includes('writeReviewApproval'), false);
    assert.equal(rec.statusWrites.includes('in_review'), false);
  });

  test('BLOCKED when an unresolved follow-up flag exists — nothing recorded', async () => {
    const rec = wire({
      listDispositions: async () => {
        const { deriveFindingId } = await import('./finding-id.js');
        return [
          {
            findingId: deriveFindingId(gap()),
            disposition: disposition({ followUp: true }),
          },
        ];
      },
    });
    await assert.rejects(
      () => approveEvaluation('e1', { actor: APPROVER, groups: REVIEWER_GROUPS }),
      UnresolvedFollowUpError
    );
    assert.equal(rec.calls.includes('writeReviewApproval'), false);
  });

  test('BLOCKED by SoD when the approver is the sole runner — nothing recorded', async () => {
    const rec = wire();
    await assert.rejects(
      // approver == RUNNER
      () => approveEvaluation('e1', { actor: RUNNER, groups: REVIEWER_GROUPS }),
      SeparationOfDutiesError
    );
    assert.equal(rec.calls.includes('writeReviewApproval'), false);
  });

  test('ALLOWED when approver != runner AND holds the reviewer group (SoD satisfied) → in_review, recorded, no publish', async () => {
    const rec = wire();
    const result = await approveEvaluation('e1', {
      actor: APPROVER,
      groups: REVIEWER_GROUPS,
    });
    // The gate lands at in_review and records the approver — it does NOT
    // remediate or publish (that is processApproval's job).
    assert.equal(result.reviewStatus, 'in_review');
    assert.equal(result.approver, APPROVER);
    assert.equal(rec.statusWrites.includes('in_review'), true);
    assert.equal(rec.calls.includes('writeReviewApproval'), true);
    assert.equal(rec.calls.includes('runRemediationPhase'), false);
    assert.equal(rec.calls.includes('publishValidatedService'), false);
    assert.equal(rec.statusWrites.includes('published'), false);
  });

  test('BLOCKED when the approver lacks the reviewer group — nothing recorded (Req 10.1)', async () => {
    // A distinct-from-runner approver who is NOT in the reviewer group is
    // rejected by the role half of SoD, even though runner≠approver holds.
    const rec = wire();
    await assert.rejects(
      () =>
        approveEvaluation('e1', {
          actor: APPROVER,
          groups: ['forge-pace-admin'],
        }),
      NotReviewerError
    );
    assert.equal(rec.calls.includes('writeReviewApproval'), false);
  });

  test('BLOCKED when no groups are supplied — reviewer role fails closed (Req 10.1)', async () => {
    // Absent groups (a caller that did not pass verified groups) must NOT be
    // treated as authorized — the reviewer gate fails closed.
    const rec = wire();
    await assert.rejects(
      () => approveEvaluation('e1', { actor: APPROVER }),
      NotReviewerError
    );
    assert.equal(rec.calls.includes('writeReviewApproval'), false);
  });

  test('the reviewer role is enforced BEFORE the runner≠approver check', async () => {
    // When the approver is the runner AND lacks the reviewer group, the group
    // gate (4) fires first — both rules would block, and either error is a
    // correct rejection; we assert the group rule takes precedence.
    const rec = wire();
    await assert.rejects(
      () =>
        approveEvaluation('e1', {
          actor: RUNNER,
          groups: ['forge-pace-admin'],
        }),
      NotReviewerError
    );
    assert.equal(rec.calls.includes('writeReviewApproval'), false);
  });

  test('REJECTED when a non-open disposition is missing its justification (defensive)', async () => {
    const rec = wire({
      listDispositions: async () => {
        const { deriveFindingId } = await import('./finding-id.js');
        // A stored not_applicable disposition with no justification — the
        // schema would reject this on write; the gate re-checks defensively.
        return [
          {
            findingId: deriveFindingId(gap()),
            disposition: disposition({
              state: 'not_applicable',
              justification: undefined,
            }),
          },
        ];
      },
    });
    await assert.rejects(
      () => approveEvaluation('e1', { actor: APPROVER, groups: REVIEWER_GROUPS }),
      MissingJustificationError
    );
    assert.equal(rec.calls.includes('writeReviewApproval'), false);
  });

  test('BLOCKED when accepted-risk authority or expiry is missing, invalid, or expired', async () => {
    for (const evidence of [
      { authorityRef: undefined, expiry: '2099-12-31' },
      { authorityRef: 'AO-MEMO-TEST', expiry: undefined },
      { authorityRef: 'AO-MEMO-TEST', expiry: '2099-02-30' },
      { authorityRef: 'AO-MEMO-TEST', expiry: '2020-01-01' },
    ]) {
      const rec = wire({
        listDispositions: async () => {
          const { deriveFindingId } = await import('./finding-id.js');
          return [
            {
              findingId: deriveFindingId(gap()),
              disposition: disposition({
                state: 'risk_accepted',
                justification: 'Accepted temporarily.',
                ...evidence,
              }),
            },
          ];
        },
      });
      await assert.rejects(
        () =>
          approveEvaluation('e1', {
            actor: APPROVER,
            at: '2026-01-01T00:00:00.000Z',
            groups: REVIEWER_GROUPS,
          }),
        ExpiredRiskAcceptanceError
      );
      assert.equal(rec.calls.includes('writeReviewApproval'), false);
    }
  });

  test('on gate success emits ONE `approve` audit event (findingId null, actor=ctx) at in_review, before any publish', async () => {
    const rec = wire();
    await approveEvaluation('e1', {
      actor: APPROVER,
      at: '2024-02-02T00:00:00.000Z',
      groups: REVIEWER_GROUPS,
    });
    const approveEvents = rec.auditEvents.filter((e) => e.action === 'approve');
    assert.equal(approveEvents.length, 1);
    assert.equal(approveEvents[0].findingId, null);
    assert.equal(approveEvents[0].actor, APPROVER); // verified JWT, not a client value
    // The gate records approver + status + audit, but never publishes.
    assert.deepEqual(rec.statusWrites, ['in_review']);
    assert.equal(rec.calls.includes('publishValidatedService'), false);
  });
});

describe('processApproval — happy path (order + adjudicated posture)', () => {
  let restore: () => void;
  beforeEach(() => {
    restore = snapshot(deps);
    return () => restore();
  });

  test('remediation (open gaps only) BEFORE publish → published', async () => {
    const rec = wire();
    const result = await processApproval('e1', PUBLISH_CONFIG);

    // ORDER: remediation strictly before publish.
    const remIdx = rec.calls.indexOf('runRemediationPhase');
    const pubIdx = rec.calls.indexOf('publishValidatedService');
    assert.ok(remIdx >= 0 && pubIdx >= 0, 'both were called');
    assert.ok(remIdx < pubIdx, 'remediation runs before publish');

    // Remediation received ONLY the open gaps.
    const remArgs = rec.remediationArgs as { openGaps: any[]; serviceName: string };
    assert.equal(remArgs.openGaps.length, 1);
    assert.equal(remArgs.serviceName, 'Amazon S3');

    // published set only after publish.
    assert.equal(result.reviewStatus, 'published');
    assert.deepEqual(rec.statusWrites, ['published']);
    assert.equal(result.approver, APPROVER);
  });

  test('writes the terminal posture with BOTH raw and adjusted, after publish', async () => {
    const rec = wire();
    await processApproval('e1', PUBLISH_CONFIG);

    // Terminal posture snapshotted at the terminal (published) state with BOTH
    // raw and adjusted (Req 7.4/7.5).
    assert.ok(rec.terminalPosture, 'terminal posture written');
    assert.equal(rec.terminalPosture.state, 'published');
    assert.ok(rec.terminalPosture.raw, 'raw matrix recorded');
    assert.ok(rec.terminalPosture.adjusted, 'adjusted matrix recorded');
    // Terminal write happens only after publish.
    const termIdx = rec.calls.indexOf('writeTerminalPosture:published');
    const pubIdx = rec.calls.indexOf('publishValidatedService');
    assert.ok(pubIdx < termIdx, 'terminal posture written after publish');
  });

  test('persists the ADJUDICATED posture back to RESULTS exactly once, AFTER publish and BEFORE setReviewStatus(published)', async () => {
    const rec = wire();
    await processApproval('e1', PUBLISH_CONFIG);

    // Called exactly once.
    const writeBackCalls = rec.calls.filter((c) => c === 'saveAdjudicatedResults');
    assert.equal(writeBackCalls.length, 1);

    // It received the adjudicated output handed to the publisher EXCEPT the
    // per-framework rows are recomputed over the open findings (badge-sync
    // fix) — everything else (surviving open gap with phase-2 remediation
    // merged in + remediationSteps + strengths/cost/roi/overlap) matches.
    const persisted = rec.adjudicatedResults as AnalysisOutput;
    const published = rec.publishArgs.results as AnalysisOutput;
    assert.ok(persisted, 'adjudicated results persisted');
    const { frameworkVerdicts: persistedFv, ...persistedRest } = persisted;
    const { frameworkVerdicts: publishedFv, ...publishedRest } = published;
    assert.deepEqual(persistedRest, publishedRest);
    // Publish keeps the RAW frameworkVerdicts (empty in this fixture); the
    // write-back recomputes the row over the surviving open mitigatable gap.
    assert.deepEqual(publishedFv, []);
    assert.equal(persistedFv.length, 1);
    assert.equal(persistedFv[0].verdict, 'conditionally_approved');
    assert.equal(persisted.gaps.length, 1);
    assert.equal(persisted.gaps[0].remediation?.type, 'CloudFormation');
    assert.equal(persisted.remediationSteps?.length, 1);

    // ORDERING (the decision): write-back is AFTER publish and strictly BEFORE
    // the lifecycle flip to `published`, so a write-back failure leaves
    // reviewStatus un-flipped and the idempotent re-run can finish it.
    const pubIdx = rec.calls.indexOf('publishValidatedService');
    const writeBackIdx = rec.calls.indexOf('saveAdjudicatedResults');
    const publishedIdx = rec.calls.indexOf('setReviewStatus:published');
    assert.ok(pubIdx < writeBackIdx, 'write-back runs after publish');
    assert.ok(
      writeBackIdx < publishedIdx,
      'write-back runs before setReviewStatus(published)'
    );
  });

  test('publish receives the ADJUDICATED posture (surviving findings + remediation merged), not the raw snapshot', async () => {
    const rec = wire({
      // Two findings: one open, one dismissed. Only the open one survives.
      getEvaluationResults: async () =>
        results({
          gaps: [
            gap(),
            gap({
              dimension: 'Logging',
              policyCitation: 'NIST 800-171 3.3.1',
              finding: 'Access logging is not enabled on the bucket at all.',
            }),
          ],
        }),
      listDispositions: async () => {
        const { deriveFindingId } = await import('./finding-id.js');
        return [
          { findingId: deriveFindingId(gap()), disposition: disposition() },
          {
            findingId: deriveFindingId(
              gap({ dimension: 'Logging', policyCitation: 'NIST 800-171 3.3.1' })
            ),
            disposition: disposition({
              state: 'dismissed',
              justification: 'Duplicate of another finding.',
            }),
          },
        ];
      },
    });

    await processApproval('e1', PUBLISH_CONFIG);

    const published = rec.publishArgs.results as AnalysisOutput;
    // The dismissed finding is excluded from the published gaps — only the
    // surviving open finding is present.
    assert.equal(published.gaps.length, 1);
    assert.equal(published.gaps[0].dimension, 'Encryption at rest');
    // The phase-2 remediation snippet was merged into the surviving finding.
    assert.equal(published.gaps[0].remediation?.type, 'CloudFormation');
    // The prioritized plan is carried through.
    assert.equal(published.remediationSteps?.length, 1);
    // Only the surviving open gap was sent to remediation.
    const remArgs = rec.remediationArgs as { openGaps: any[] };
    assert.equal(remArgs.openGaps.length, 1);
    assert.equal(remArgs.openGaps[0].dimension, 'Encryption at rest');
  });

  test('accepted risk remains a counted published gap while N/A is excluded', async () => {
    // Four findings, four dispositions: one open, one N/A, one accepted risk,
    // and one dismissed. Open and accepted-risk findings stay in the counted
    // published gaps; only the open one goes to remediation. N/A is excluded,
    // and dismissed remains snapshot-only.
    const openGap = gap();
    const naGap = gap({
      dimension: 'Physical access',
      policyCitation: 'CMMC PE.L2-3.10.1',
      framework: 'CMMC Level 3',
      finding: 'Data-center physical controls are not enforced by the service.',
    });
    const riskGap = gap({
      dimension: 'MFA',
      policyCitation: 'NIST 800-171 3.5.3',
      finding: 'The service does not enforce hardware MFA for all principals.',
      remediation: {
        type: 'IAM',
        summary: 'Stale pre-review remediation must be removed.',
        code: '{}',
      },
    });
    const dismissedGap = gap({
      dimension: 'Duplicate logging',
      policyCitation: 'NIST 800-171 3.3.1',
      finding: 'Access logging is not enabled (duplicate of another finding).',
    });

    const rec = wire({
      getEvaluationResults: async () =>
        results({ gaps: [openGap, naGap, riskGap, dismissedGap] }),
      getOriginalSnapshot: async () =>
        results({ gaps: [openGap, naGap, riskGap, dismissedGap] }),
      listDispositions: async () => {
        const { deriveFindingId } = await import('./finding-id.js');
        return [
          { findingId: deriveFindingId(openGap), disposition: disposition() },
          {
            findingId: deriveFindingId(naGap),
            disposition: disposition({
              state: 'not_applicable',
              justification: 'Physical security is inherited from the AWS region.',
            }),
          },
          {
            findingId: deriveFindingId(riskGap),
            disposition: disposition({
              state: 'risk_accepted',
              justification: 'Accepted for the pilot; software MFA in use.',
              authorityRef: 'AO-memo-2026-014',
              expiry: '2099-12-31',
            }),
          },
          {
            findingId: deriveFindingId(dismissedGap),
            disposition: disposition({
              state: 'dismissed',
              justification: 'Duplicate of the encryption finding.',
            }),
          },
        ];
      },
    });

    await processApproval('e1', PUBLISH_CONFIG);

    const publishOpts = rec.publishArgs as {
      results: AnalysisOutput;
      exclusions: Array<Record<string, unknown>>;
    };

    // Open and accepted-risk findings remain published and counted. Only the
    // genuinely excluded N/A finding is in the exclusion record.
    assert.equal(publishOpts.results.gaps.length, 2);
    const publishedRisk = publishOpts.results.gaps.find(
      (finding) => finding.dimension === 'MFA'
    );
    assert.equal(publishedRisk?.disposition?.state, 'risk_accepted');
    assert.equal(publishedRisk?.disposition?.authorityRef, 'AO-memo-2026-014');
    assert.equal(publishedRisk?.disposition?.expiry, '2099-12-31');
    assert.equal(
      publishedRisk?.disposition?.justification,
      'Accepted for the pilot; software MFA in use.'
    );
    assert.equal(publishedRisk?.remediation, undefined);

    assert.equal(publishOpts.exclusions.length, 1);
    assert.equal(publishOpts.exclusions[0].state, 'not_applicable');
    assert.equal(
      publishOpts.exclusions[0].justification,
      'Physical security is inherited from the AWS region.'
    );

    // Only the open gap was sent to remediation; accepted risk remains unmet
    // and counted without pretending that a remediation was applied.
    const remArgs = rec.remediationArgs as { openGaps: any[] };
    assert.equal(remArgs.openGaps.length, 1);
  });

  test('the published/response verdict is the ADJUSTED verdict (over open findings), not the raw verdict', async () => {
    // Raw snapshot: a NON-mitigatable high gap (a hard stop → not_approved).
    // Working posture: the reviewer marked it not_applicable, leaving only a
    // mitigatable medium open → the ADJUSTED verdict is conditionally_approved.
    // The response's adjusted matrix must reflect the adjusted set, and the
    // published gaps must NOT include the excluded hard-stop finding.
    const hardStop = gap({ severity: 'high', isMitigatable: false });
    const openMedium = gap({
      dimension: 'Logging',
      policyCitation: 'NIST 800-171 3.3.1',
      finding: 'Access logging is not enabled on the bucket at all.',
      severity: 'medium',
      isMitigatable: true,
    });

    const rec = wire({
      getEvaluationResults: async () => results({ gaps: [hardStop, openMedium] }),
      getOriginalSnapshot: async () => results({ gaps: [hardStop, openMedium] }),
      listDispositions: async () => {
        const { deriveFindingId } = await import('./finding-id.js');
        return [
          {
            findingId: deriveFindingId(hardStop),
            disposition: disposition({
              state: 'not_applicable',
              justification: 'The control is inherited from the platform boundary.',
            }),
          },
          { findingId: deriveFindingId(openMedium), disposition: disposition() },
        ];
      },
    });

    const result = await processApproval('e1', PUBLISH_CONFIG);

    // The excluded hard-stop is not a published gap; only the open medium is.
    const publishOpts = rec.publishArgs as { results: AnalysisOutput };
    assert.equal(publishOpts.results.gaps.length, 1);
    assert.equal(publishOpts.results.gaps[0].dimension, 'Logging');

    // The adjusted verdict for NIST 800-171 is conditionally_approved (the
    // hard stop was excluded). The raw posture (with the hard stop) would be
    // not_approved — the terminal posture preserves BOTH.
    assert.equal(result.adjusted['NIST 800-171'], 'conditionally_approved');
    assert.equal(rec.terminalPosture.raw['NIST 800-171'], 'not_approved');
    assert.equal(rec.terminalPosture.adjusted['NIST 800-171'], 'conditionally_approved');
  });

  test('the published document is attributed to the persisted gated approver', async () => {
    const rec = wire();
    await processApproval('e1', PUBLISH_CONFIG);
    assert.equal(rec.publishArgs.evaluatedBy, APPROVER);
  });
});

describe('processApproval — idempotent re-delivery', () => {
  let restore: () => void;
  beforeEach(() => {
    restore = snapshot(deps);
    return () => restore();
  });

  test('an already-published evaluation is a terminal no-op — no remediation, no double publish', async () => {
    // Lambda delivers 'Event' invokes at-least-once; a duplicate delivery of an
    // already-published evaluation must NOT re-run remediation or re-publish.
    const rec = wire({ getReviewStatus: async () => 'published' });
    const result = await processApproval('e1', PUBLISH_CONFIG);
    assert.equal(result.alreadyPublished, true);
    assert.equal(result.reviewStatus, 'published');
    assert.equal(rec.calls.includes('runRemediationPhase'), false);
    assert.equal(rec.calls.includes('publishValidatedService'), false);
    // No second published write either.
    assert.equal(rec.statusWrites.includes('published'), false);
    // And NO RESULTS write-back on the idempotent no-op path.
    assert.equal(rec.calls.includes('saveAdjudicatedResults'), false);
  });

  test('the worker fails closed when lifecycle state cannot be read', async () => {
    const rec = wire({
      getReviewStatus: async () => {
        throw new Error('DDB read error');
      },
    });
    await assert.rejects(
      () => processApproval('e1', PUBLISH_CONFIG),
      /DDB read error/
    );
    assert.equal(rec.calls.includes('publishValidatedService'), false);
  });
});

describe('processApproval — remediation failure is fail-closed', () => {
  let restore: () => void;
  beforeEach(() => {
    restore = snapshot(deps);
    return () => restore();
  });

  test('remediation FAILS → failed on remediation step, dispositions retained, NOT published', async () => {
    const rec = wire({
      runRemediationPhase: async () => {
        throw new Error('Bedrock timeout');
      },
    });

    await assert.rejects(
      () => processApproval('e1', PUBLISH_CONFIG),
      RemediationFailedError
    );

    // publish NOT called; reviewStatus NOT published.
    assert.equal(rec.calls.includes('publishValidatedService'), false);
    assert.equal(rec.statusWrites.includes('published'), false);
    // Fail-closed: the adjudicated RESULTS write-back must NOT run when
    // remediation failed (nothing published, nothing persisted).
    assert.equal(rec.calls.includes('saveAdjudicatedResults'), false);
    // Evaluation marked failed on the remediation step.
    assert.equal(rec.failedStatus.status, 'failed');
    assert.match(rec.failedStatus.stage, /[Rr]emediation/);
  });
});

describe('buildAdjudicatedGaps — pure merge', () => {
  test('binds remediation by findingId, falls back to tuple, keeps unmatched gaps', () => {
    const f1 = gap();
    const f2 = gap({
      dimension: 'Logging',
      policyCitation: 'NIST 800-171 3.3.1',
      finding: 'Access logging is not enabled on the bucket at all.',
    });
    const merged = buildAdjudicatedGaps(
      [f1, f2],
      ['id-1', 'id-2'],
      [
        {
          findingId: 'id-1',
          dimension: f1.dimension,
          policyCitation: f1.policyCitation,
          framework: f1.framework,
          remediation: { type: 'IAM', summary: 's', code: 'c' },
        },
        // f2 matched only by tuple (no findingId echoed).
        {
          dimension: f2.dimension,
          policyCitation: f2.policyCitation,
          framework: f2.framework,
          remediation: { type: 'SCP', summary: 's2', code: 'c2' },
        },
      ]
    );
    assert.equal(merged[0].remediation?.type, 'IAM');
    assert.equal(merged[1].remediation?.type, 'SCP');
  });

  test('a surviving gap with no matching remediation is still published unchanged', () => {
    const f1 = gap();
    const merged = buildAdjudicatedGaps([f1], ['id-1'], []);
    assert.equal(merged.length, 1);
    assert.equal(merged[0].remediation, undefined);
  });
});

describe('buildAdjudicatedExclusions — pure', () => {
  test('emits only excluded-but-visible states; open and dismissed are omitted', async () => {
    const { deriveFindingId } = await import('./finding-id.js');
    const openGap = gap();
    const naGap = gap({ dimension: 'Physical', policyCitation: 'CMMC PE.1' });
    const riskGap = gap({ dimension: 'MFA', policyCitation: 'NIST 3.5.3' });
    const compGap = gap({ dimension: 'Session', policyCitation: 'NIST 3.1.10' });
    const dismissedGap = gap({ dimension: 'Dup', policyCitation: 'NIST 3.3.1' });

    const byId = new Map([
      [deriveFindingId(openGap), disposition()],
      [
        deriveFindingId(naGap),
        disposition({ state: 'not_applicable', justification: 'inherited' }),
      ],
      [
        deriveFindingId(riskGap),
        disposition({
          state: 'risk_accepted',
          justification: 'pilot',
          authorityRef: 'AO-1',
          expiry: '2099-12-31',
        }),
      ],
      [
        deriveFindingId(compGap),
        disposition({ state: 'compensating_control', justification: 'SSO policy' }),
      ],
      [
        deriveFindingId(dismissedGap),
        disposition({ state: 'dismissed', justification: 'duplicate' }),
      ],
    ]);

    const exclusions = buildAdjudicatedExclusions(
      [openGap, naGap, riskGap, compGap, dismissedGap],
      byId
    );

    const states = exclusions.map((e) => e.state).sort();
    assert.deepEqual(states, [
      'compensating_control',
      'not_applicable',
    ]);
    // Accepted risk remains an active gap, not an exclusion.
    assert.equal(
      exclusions.some((e) => (e.state as string) === 'risk_accepted'),
      false
    );
    const na = exclusions.find((e) => e.state === 'not_applicable')!;
    assert.equal(na.authorityRef, undefined);
    assert.equal(na.expiry, undefined);
  });

  test('an undispositioned finding is not an exclusion (it counts as open)', async () => {
    const { deriveFindingId: _d } = await import('./finding-id.js');
    void _d;
    const f = gap();
    // Empty disposition map → finding has no disposition → not excluded.
    const exclusions = buildAdjudicatedExclusions([f], new Map());
    assert.equal(exclusions.length, 0);
  });
});

describe('processApproval — RESULTS write-back carries ADJUSTED frameworkVerdicts (badge-sync fix)', () => {
  let restore: () => void;
  beforeEach(() => {
    restore = snapshot(deps);
    return () => restore();
  });

  test('risk acceptance preserves the unmet hard stop in published and adjusted verdicts', async () => {
    // The raw row is not_approved because this is a non-mitigatable high hard
    // stop. Accepting its risk does not satisfy the requirement:
    //   - S3 keeps the raw row and the accepted-risk gap;
    //   - RESULTS recomputes to the same not_approved verdict and one hard stop.
    const hardStop = gap({ severity: 'high', isMitigatable: false });

    const rawRow = {
      framework: 'NIST 800-171',
      verdict: 'not_approved' as const,
      gapCount: 1,
      mitigatableCount: 0,
      hardStopCount: 1,
      summary: 'One hard stop blocks approval.',
    };

    const rec = wire({
      getEvaluationResults: async () =>
        results({ gaps: [hardStop], frameworkVerdicts: [rawRow] }),
      getOriginalSnapshot: async () =>
        results({ gaps: [hardStop], frameworkVerdicts: [rawRow] }),
      listDispositions: async () => {
        const { deriveFindingId } = await import('./finding-id.js');
        return [
          {
            findingId: deriveFindingId(hardStop),
            disposition: disposition({
              state: 'risk_accepted',
              justification: 'Accepted for the pilot by the AO.',
              authorityRef: 'AO-memo-2026-014',
              expiry: '2099-12-31',
            }),
          },
        ];
      },
    });

    await processApproval('e1', PUBLISH_CONFIG);

    // --- S3 PUBLISH: raw frameworkVerdicts UNCHANGED -----------------------
    const published = rec.publishArgs.results as AnalysisOutput;
    assert.deepEqual(
      published.frameworkVerdicts,
      [rawRow],
      'publish object keeps the ORIGINAL raw frameworkVerdicts'
    );
    // Accepted risk remains an active, counted hard-stop gap and is not an
    // exclusion. It carries the disposition metadata for audit/grounding.
    assert.equal(published.gaps.length, 1);
    assert.equal(published.gaps[0].disposition?.state, 'risk_accepted');
    assert.equal(rec.publishArgs.exclusions.length, 0);

    const writeBack = rec.adjudicatedResults as AnalysisOutput;
    assert.equal(writeBack.frameworkVerdicts.length, 1);
    const row = writeBack.frameworkVerdicts[0];
    assert.equal(row.framework, 'NIST 800-171');
    assert.equal(row.verdict, 'not_approved');
    assert.equal(row.gapCount, 1);
    assert.equal(row.hardStopCount, 1);
    assert.equal(row.mitigatableCount, 0);
    assert.equal(row.summary, 'One hard stop blocks approval.');
    assert.deepEqual(writeBack.gaps, published.gaps);
  });

  test('write-back keeps a surviving mitigatable gap as conditionally_approved', async () => {
    // The raw row was not_approved (a hard-stop), but after review the only
    // surviving open finding is a mitigatable medium → the write-back row is
    // conditionally_approved; publish still carries the raw not_approved row.
    const hardStop = gap({ severity: 'high', isMitigatable: false });
    const openMedium = gap({
      dimension: 'Logging',
      policyCitation: 'NIST 800-171 3.3.1',
      finding: 'Access logging is not enabled on the bucket at all.',
      severity: 'medium',
      isMitigatable: true,
    });
    const rawRow = {
      framework: 'NIST 800-171',
      verdict: 'not_approved' as const,
      gapCount: 2,
      mitigatableCount: 1,
      hardStopCount: 1,
      summary: 'Raw summary.',
    };

    const rec = wire({
      getEvaluationResults: async () =>
        results({ gaps: [hardStop, openMedium], frameworkVerdicts: [rawRow] }),
      getOriginalSnapshot: async () =>
        results({ gaps: [hardStop, openMedium], frameworkVerdicts: [rawRow] }),
      listDispositions: async () => {
        const { deriveFindingId } = await import('./finding-id.js');
        return [
          {
            findingId: deriveFindingId(hardStop),
            disposition: disposition({
              state: 'not_applicable',
              justification: 'Inherited from the platform boundary.',
            }),
          },
          { findingId: deriveFindingId(openMedium), disposition: disposition() },
        ];
      },
    });

    await processApproval('e1', PUBLISH_CONFIG);

    const writeBack = rec.adjudicatedResults as AnalysisOutput;
    const row = writeBack.frameworkVerdicts[0];
    assert.equal(row.verdict, 'conditionally_approved');
    assert.equal(row.gapCount, 1);
    assert.equal(row.mitigatableCount, 1);
    assert.equal(row.hardStopCount, 0);

    // Publish still carries the ORIGINAL raw not_approved row.
    const published = rec.publishArgs.results as AnalysisOutput;
    assert.equal(published.frameworkVerdicts[0].verdict, 'not_approved');
  });
});


test('async approval worker requires a persisted gated approval', async () => {
  const restore = snapshot(deps);
  try {
    const rec = wire({ getReviewSession: async () => null });
    await assert.rejects(
      () => processApproval('e1', PUBLISH_CONFIG),
      InvalidApprovalStateError,
    );
    assert.equal(rec.calls.includes('runRemediationPhase'), false);
    assert.equal(rec.calls.includes('publishValidatedService'), false);
  } finally {
    restore();
  }
});
