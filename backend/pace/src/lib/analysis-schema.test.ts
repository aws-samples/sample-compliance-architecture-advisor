import { test } from 'node:test';
import assert from 'node:assert/strict';

import {
  AnalysisOutputSchema,
  AnalysisRequestSchema,
  AssessmentOutputSchema,
  DISPOSITION_STATE_VALUES,
  DispositionSchema,
  DispositionStateSchema,
  dispositionCountsTowardVerdict,
  dispositionRequiresJustification,
  isFutureRiskAcceptanceExpiry,
  isValidRiskAcceptanceExpiry,
  GapFindingSchema,
  RemediationOutputSchema,
} from './analysis-schema.js';
import type { DispositionState } from './analysis-schema.js';

function validOutput() {
  return {
    frameworkVerdicts: [
      {
        framework: 'NIST 800-171',
        verdict: 'conditionally_approved',
        gapCount: 1,
        mitigatableCount: 1,
        hardStopCount: 0,
        summary: 'Compliant once CMK encryption is enforced.',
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
        remediation: {
          type: 'CloudFormation',
          summary: 'Set the bucket encryption to aws:kms with a CMK.',
          code: 'BucketEncryption: {...}',
        },
      },
    ],
    strengths: [
      {
        dimension: 'Access logging',
        finding: 'Server access logging is enabled by default.',
        policyCitation: 'NIST 800-171 3.3.1 - Audit Records',
        framework: 'NIST 800-171',
      },
    ],
    costOptimizations: [
      {
        recommendation: 'Move infrequently accessed objects to S3 IA.',
        estimatedSavings: '~15%',
        implementationComplexity: 'low',
      },
    ],
    roiAnalysis: {
      remediationCost: 'Low',
      riskReduction: 'High',
      productivityGains: 'Minimal',
      timeToValue: 'Days',
    },
    frameworkOverlap: [
      {
        requirement: 'Encryption at rest',
        frameworks: ['NIST 800-171', 'FedRAMP High'],
        sharedImplementation: 'One CMK policy satisfies both frameworks.',
      },
    ],
    remediationSteps: [
      {
        step: 1,
        action: 'Enable CMK encryption on the bucket.',
        priority: 'immediate',
        estimatedEffort: '1 hour',
      },
    ],
  };
}

test('a well-formed analysis payload is accepted', () => {
  const parsed = AnalysisOutputSchema.parse(validOutput());
  assert.equal(parsed.gaps.length, 1);
  assert.equal(parsed.gaps[0].framework, 'NIST 800-171');
});

test('strengths.framework is optional', () => {
  const payload = validOutput();
  delete (payload.strengths[0] as Record<string, unknown>).framework;
  const parsed = AnalysisOutputSchema.parse(payload);
  assert.equal(parsed.strengths[0].framework, undefined);
});

test('gaps.framework is required', () => {
  const payload = validOutput();
  delete (payload.gaps[0] as Record<string, unknown>).framework;
  assert.equal(AnalysisOutputSchema.safeParse(payload).success, false);
});

test('a severity outside the enum is rejected', () => {
  const payload = validOutput();
  payload.gaps[0].severity = 'catastrophic';
  const result = AnalysisOutputSchema.safeParse(payload);
  assert.equal(result.success, false);
});

test('a finding under 10 characters is rejected', () => {
  const payload = validOutput();
  payload.gaps[0].finding = 'too short';
  assert.equal(payload.gaps[0].finding.length < 10, true);
  assert.equal(AnalysisOutputSchema.safeParse(payload).success, false);

  // The same floor applies to strengths.
  const strengthPayload = validOutput();
  strengthPayload.strengths[0].finding = 'short';
  assert.equal(AnalysisOutputSchema.safeParse(strengthPayload).success, false);
});

test('a finding of exactly 10 characters is accepted', () => {
  const payload = validOutput();
  payload.gaps[0].finding = '0123456789';
  assert.equal(AnalysisOutputSchema.safeParse(payload).success, true);
});

test('a gap finding requires a non-empty policy citation', () => {
  const result = GapFindingSchema.safeParse({
    dimension: 'Encryption',
    finding: 'A sufficiently long finding string.',
    policyCitation: '',
    framework: 'NIST 800-171',
    severity: 'low',
    isMitigatable: true,
  });
  assert.equal(result.success, false);
});

test('serviceName over 100 characters is rejected', () => {
  assert.equal(
    AnalysisRequestSchema.safeParse({ serviceName: 'a'.repeat(101) }).success,
    false,
  );
  assert.equal(
    AnalysisRequestSchema.safeParse({ serviceName: 'a'.repeat(100) }).success,
    true,
  );
  assert.equal(AnalysisRequestSchema.safeParse({ serviceName: '' }).success, false);
});

// ---------------------------------------------------------------------------
// Assessment phase (phase 1) — findings only, no remediation.
// (pace-review-and-adjudication task 1.1)
// ---------------------------------------------------------------------------

function validAssessmentOutput() {
  return {
    frameworkVerdicts: [
      {
        framework: 'NIST 800-171',
        verdict: 'conditionally_approved',
        gapCount: 1,
        mitigatableCount: 1,
        hardStopCount: 0,
        summary: 'Compliant once CMK encryption is enforced.',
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
    strengths: [
      {
        dimension: 'Access logging',
        finding: 'Server access logging is enabled by default.',
        policyCitation: 'NIST 800-171 3.3.1 - Audit Records',
        framework: 'NIST 800-171',
      },
    ],
    costOptimizations: [
      {
        recommendation: 'Move infrequently accessed objects to S3 IA.',
        estimatedSavings: '~15%',
        implementationComplexity: 'low',
      },
    ],
    roiAnalysis: {
      remediationCost: 'Low',
      riskReduction: 'High',
      productivityGains: 'Minimal',
      timeToValue: 'Days',
    },
    frameworkOverlap: [
      {
        requirement: 'Encryption at rest',
        frameworks: ['NIST 800-171', 'FedRAMP High'],
        sharedImplementation: 'One CMK policy satisfies both frameworks.',
      },
    ],
  };
}

test('an assessment output with no remediation and no remediationSteps is accepted', () => {
  const parsed = AssessmentOutputSchema.parse(validAssessmentOutput());
  assert.equal(parsed.gaps.length, 1);
  assert.equal(parsed.gaps[0].framework, 'NIST 800-171');
  // Cross-cutting outputs that describe findings (not fixes) stay in phase 1.
  assert.equal(parsed.frameworkOverlap.length, 1);
  assert.equal(parsed.roiAnalysis.riskReduction, 'High');
  assert.equal(parsed.costOptimizations.length, 1);
});

test('assessment gaps still require a non-empty policy citation (cite-or-fail)', () => {
  const payload = validAssessmentOutput();
  payload.gaps[0].policyCitation = '';
  assert.equal(AssessmentOutputSchema.safeParse(payload).success, false);
});

test('a phase-1 assessment output is also a valid AnalysisOutput (remediation optional)', () => {
  // The persistence/publish path types results as AnalysisOutput; a
  // findings-only assessment must satisfy that superset.
  assert.equal(AnalysisOutputSchema.safeParse(validAssessmentOutput()).success, true);
});

// ---------------------------------------------------------------------------
// Remediation phase (phase 2) — per-open-gap fixes + prioritized plan.
// (pace-review-and-adjudication task 1.2, Requirement 1.3)
// ---------------------------------------------------------------------------

function validRemediationOutput() {
  return {
    gaps: [
      {
        dimension: 'Encryption at rest',
        finding: 'The bucket does not enforce a customer-managed KMS key.',
        policyCitation: 'NIST 800-171 3.13.10 - Key Management',
        framework: 'NIST 800-171',
        severity: 'medium',
        isMitigatable: true,
        remediation: {
          type: 'CloudFormation',
          summary: 'Set the bucket encryption to aws:kms with a CMK.',
          code: 'BucketEncryption:\n  ServerSideEncryptionConfiguration: [...]',
        },
      },
    ],
    remediationSteps: [
      {
        step: 1,
        action: 'Enable CMK encryption on the bucket.',
        priority: 'immediate',
        estimatedEffort: '1 hour',
      },
    ],
  };
}

test('a well-formed remediation output is accepted', () => {
  const parsed = RemediationOutputSchema.parse(validRemediationOutput());
  assert.equal(parsed.gaps.length, 1);
  assert.equal(parsed.gaps[0].remediation.type, 'CloudFormation');
  assert.equal(parsed.remediationSteps.length, 1);
});

test('an optional findingId is accepted on a remediated gap', () => {
  const payload = validRemediationOutput();
  (payload.gaps[0] as Record<string, unknown>).findingId = 'nist-800-171|3.13.10|encryption';
  const parsed = RemediationOutputSchema.parse(payload);
  assert.equal(parsed.gaps[0].findingId, 'nist-800-171|3.13.10|encryption');
});

test('a remediated gap missing remediation.code is rejected (no partial fix)', () => {
  const payload = validRemediationOutput();
  delete (payload.gaps[0].remediation as Record<string, unknown>).code;
  assert.equal(RemediationOutputSchema.safeParse(payload).success, false);
});

test('a remediated gap missing remediation.summary is rejected', () => {
  const payload = validRemediationOutput();
  delete (payload.gaps[0].remediation as Record<string, unknown>).summary;
  assert.equal(RemediationOutputSchema.safeParse(payload).success, false);
});

test('a remediated gap with no remediation object at all is rejected', () => {
  const payload = validRemediationOutput();
  delete (payload.gaps[0] as Record<string, unknown>).remediation;
  assert.equal(RemediationOutputSchema.safeParse(payload).success, false);
});

test('a remediation output missing remediationSteps is rejected', () => {
  const payload = validRemediationOutput();
  delete (payload as Record<string, unknown>).remediationSteps;
  assert.equal(RemediationOutputSchema.safeParse(payload).success, false);
});

test('remediated gaps still require a non-empty policy citation (cite-or-fail)', () => {
  const payload = validRemediationOutput();
  payload.gaps[0].policyCitation = '';
  assert.equal(RemediationOutputSchema.safeParse(payload).success, false);
});

test('a non-uuid evaluationId is rejected', () => {
  assert.equal(
    AnalysisRequestSchema.safeParse({
      serviceName: 'Amazon S3',
      evaluationId: 'not-a-uuid',
    }).success,
    false,
  );
  assert.equal(
    AnalysisRequestSchema.safeParse({
      serviceName: 'Amazon S3',
      evaluationId: '3f0c8d3e-6a1b-4c2d-8e9f-0a1b2c3d4e5f',
    }).success,
    true,
  );
  // evaluationId is optional, so omitting it is still valid.
  assert.equal(
    AnalysisRequestSchema.safeParse({ serviceName: 'Amazon S3' }).success,
    true,
  );
});

// ---------------------------------------------------------------------
// Per-finding disposition record
// (pace-review-and-adjudication task 5.1, Req 3.3 / 7.2 / 7.3)
// ---------------------------------------------------------------------

/** A minimal valid `open` disposition (needs no justification). */
function openDisposition(over: Record<string, unknown> = {}) {
  return {
    state: 'open',
    decidedBy: 'reviewer-1',
    decidedAt: '2026-07-01T00:00:00.000Z',
    ...over,
  };
}

const NON_OPEN_STATES: DispositionState[] = [
  'not_applicable',
  'risk_accepted',
  'compensating_control',
  'dismissed',
];

test('the disposition state vocabulary is the exact set of stable codes', () => {
  // These codes are the stable contract (audit trail / adjusted verdict /
  // published doc key off them, never UI labels) — pin them.
  assert.deepEqual(
    [...DISPOSITION_STATE_VALUES],
    ['open', 'not_applicable', 'risk_accepted', 'compensating_control', 'dismissed'],
  );
});

test('the state enum rejects junk / relabelled codes', () => {
  assert.equal(DispositionStateSchema.safeParse('open').success, true);
  // UI labels are NOT stored codes.
  assert.equal(DispositionStateSchema.safeParse('Confirm').success, false);
  assert.equal(DispositionStateSchema.safeParse('accept_risk').success, false);
  assert.equal(DispositionStateSchema.safeParse('OPEN').success, false);
  assert.equal(DispositionStateSchema.safeParse('').success, false);
  assert.equal(DispositionStateSchema.safeParse('bogus').success, false);
});

test('dispositionRequiresJustification is true for every non-open state, false for open', () => {
  assert.equal(dispositionRequiresJustification('open'), false);
  for (const s of NON_OPEN_STATES) {
    assert.equal(dispositionRequiresJustification(s), true);
  }
});

test('an open disposition needs no justification', () => {
  const parsed = DispositionSchema.parse(openDisposition());
  assert.equal(parsed.state, 'open');
  assert.equal(parsed.justification, undefined);
});

test('followUp defaults to false and editedFromOriginal defaults to false', () => {
  const parsed = DispositionSchema.parse(openDisposition());
  assert.equal(parsed.followUp, false);
  assert.equal(parsed.editedFromOriginal, false);
});

test('a non-open state WITHOUT a justification is rejected', () => {
  for (const state of NON_OPEN_STATES) {
    const result = DispositionSchema.safeParse(openDisposition({ state }));
    assert.equal(result.success, false, `${state} without justification should fail`);
  }
});

test('a non-open state with a BLANK/whitespace justification is rejected', () => {
  for (const state of NON_OPEN_STATES) {
    const result = DispositionSchema.safeParse(
      openDisposition({ state, justification: '   ' }),
    );
    assert.equal(result.success, false, `${state} with blank justification should fail`);
  }
});

test('a non-open state with its required evidence is accepted', () => {
  for (const state of NON_OPEN_STATES) {
    const parsed = DispositionSchema.parse(
      openDisposition({
        state,
        justification: 'Documented reason for the decision.',
        ...(state === 'risk_accepted'
          ? { authorityRef: 'AO-MEMO-TEST', expiry: '2099-12-31' }
          : {}),
      }),
    );
    assert.equal(parsed.state, state);
    assert.equal(parsed.justification, 'Documented reason for the decision.');
  }
});

test('risk_accepted requires authorityRef and a valid expiry', () => {
  const base = {
    state: 'risk_accepted',
    justification: 'Accepted per AO memo.',
  };
  assert.equal(DispositionSchema.safeParse(openDisposition(base)).success, false);
  assert.equal(
    DispositionSchema.safeParse(
      openDisposition({ ...base, authorityRef: 'AO-MEMO-2026-014' }),
    ).success,
    false,
  );
  assert.equal(
    DispositionSchema.safeParse(
      openDisposition({
        ...base,
        authorityRef: 'AO-MEMO-2026-014',
        expiry: '2099-02-30',
      }),
    ).success,
    false,
  );

  const parsed = DispositionSchema.parse(
    openDisposition({
      ...base,
      authorityRef: 'AO-MEMO-2026-014',
      expiry: '2099-12-31',
    }),
  );
  assert.equal(parsed.authorityRef, 'AO-MEMO-2026-014');
  assert.equal(parsed.expiry, '2099-12-31');
});

test('expiry validation preserves expired history but action validation requires future', () => {
  assert.equal(isValidRiskAcceptanceExpiry('2020-12-31'), true);
  assert.equal(isFutureRiskAcceptanceExpiry('2020-12-31', Date.UTC(2021, 0, 1)), false);
  assert.equal(isFutureRiskAcceptanceExpiry('2099-12-31', Date.UTC(2021, 0, 1)), true);
  assert.equal(isValidRiskAcceptanceExpiry('2099-13-01'), false);
  assert.equal(isValidRiskAcceptanceExpiry('2099-12-31T24:00:00Z'), false);
});

test('accepted risk remains counted while true exclusions do not', () => {
  assert.equal(dispositionCountsTowardVerdict('open'), true);
  assert.equal(dispositionCountsTowardVerdict('risk_accepted'), true);
  assert.equal(dispositionCountsTowardVerdict('not_applicable'), false);
  assert.equal(dispositionCountsTowardVerdict('compensating_control'), false);
  assert.equal(dispositionCountsTowardVerdict('dismissed'), false);
});

test('originalValue is preserved as a flexible object for diffing', () => {
  const original = {
    finding: 'The original AI wording of the finding.',
    severity: 'high',
    framework: 'NIST 800-171',
  };
  const parsed = DispositionSchema.parse(
    openDisposition({ editedFromOriginal: true, originalValue: original }),
  );
  assert.deepEqual(parsed.originalValue, original);
  assert.equal(parsed.editedFromOriginal, true);
});

test('decidedBy and decidedAt are required (they carry attribution)', () => {
  assert.equal(
    DispositionSchema.safeParse({ state: 'open', decidedAt: '2026-07-01T00:00:00.000Z' }).success,
    false,
  );
  assert.equal(
    DispositionSchema.safeParse({ state: 'open', decidedBy: 'reviewer-1' }).success,
    false,
  );
  assert.equal(
    DispositionSchema.safeParse({ state: 'open', decidedBy: '', decidedAt: '2026-07-01T00:00:00.000Z' })
      .success,
    false,
  );
});
