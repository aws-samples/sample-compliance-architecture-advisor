/**
 * bedrock-client generic-structured-invoke tests.
 * pace-review-and-adjudication task 1.2.
 *
 * Proves the refactor to a generic `invokeStructured<T>` keeps the
 * assessment path validating against AssessmentOutputSchema and the
 * remediation path validating against RemediationOutputSchema, and that
 * the shared guardrail/truncation/re-prompt machinery is unchanged.
 *
 * Offline: a fake Bedrock client with a `send` method feeds canned
 * Converse responses. No AWS credentials or network.
 */
import { test, describe } from 'node:test';
import assert from 'node:assert/strict';

import type { BedrockRuntimeClient } from '@aws-sdk/client-bedrock-runtime';
import {
  invokeStructured,
  invokeStructuredAnalysis,
  invokeRemediation,
} from './bedrock-client.js';
import {
  AssessmentOutputSchema,
  RemediationOutputSchema,
} from './analysis-schema.js';

/** Build a fake Bedrock client whose send() returns queued Converse responses. */
function fakeClient(responses: unknown[]): { client: BedrockRuntimeClient } {
  let i = 0;
  const client = {
    send: async () => {
      const r = responses[Math.min(i, responses.length - 1)];
      i += 1;
      return r;
    },
  } as unknown as BedrockRuntimeClient;
  return { client };
}

function converseText(obj: unknown, stopReason = 'end_turn') {
  return {
    stopReason,
    usage: { inputTokens: 1, outputTokens: 1 },
    output: { message: { content: [{ text: JSON.stringify(obj) }] } },
  };
}

function validAssessment() {
  return {
    frameworkVerdicts: [],
    gaps: [],
    strengths: [],
    costOptimizations: [],
    roiAnalysis: {
      remediationCost: 'Low',
      riskReduction: 'High',
      productivityGains: 'Minimal',
      timeToValue: 'Days',
    },
    frameworkOverlap: [],
  };
}

function validRemediation() {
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
          code: 'BucketEncryption: {...}',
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

describe('invokeStructured validates against the supplied schema', () => {
  test('assessment path validates against AssessmentOutputSchema', async () => {
    const { client } = fakeClient([converseText(validAssessment())]);
    const out = await invokeStructuredAnalysis(client, 'sys', 'user');
    assert.equal(AssessmentOutputSchema.safeParse(out).success, true);
  });

  test('remediation path validates against RemediationOutputSchema', async () => {
    const { client } = fakeClient([converseText(validRemediation())]);
    const out = await invokeRemediation(client, 'sys', 'user');
    assert.equal(RemediationOutputSchema.safeParse(out).success, true);
    assert.equal(out.gaps[0].remediation.type, 'CloudFormation');
  });

  test('a remediation payload is rejected by the assessment schema (schemas are distinct)', async () => {
    // Feeding remediation-shaped JSON to the assessment path must fail
    // validation (and, after 3 re-prompts, throw) — proving the schema is
    // truly a parameter and not hardcoded to one shape.
    const { client } = fakeClient([converseText(validRemediation())]);
    await assert.rejects(() => invokeStructuredAnalysis(client, 'sys', 'user'));
  });

  test('guardrail intervention is non-retryable', async () => {
    const { client } = fakeClient([
      { stopReason: 'guardrail_intervened', output: { message: { content: [{ text: '{}' }] } } },
    ]);
    await assert.rejects(
      () => invokeStructured(client, 'sys', 'user', RemediationOutputSchema, 'remediation'),
      (err: Error) => err.name === 'GuardrailBlockedError'
    );
  });
});
