import { test, beforeEach } from 'node:test';
import assert from 'node:assert/strict';
import type { AnalysisOutput } from './analysis-schema.js';

const actions = await import('./evaluation-actions.js');
const {
  sendBackEvaluation,
  overrideVerdict,
  addReviewNote,
  EvaluationNotFoundError,
  JustificationRequiredError,
  EmptyNoteError,
  ReviewNotMutableError,
  deps,
} = actions;

function snapshot<T extends object>(obj: T): () => void {
  const original = { ...obj };
  return () => Object.assign(obj, original);
}

const status = {
  status: 'pending',
  currentStage: '',
  serviceName: 'Amazon S3',
  createdAt: '2024-01-01T00:00:00.000Z',
  userId: 'runner-1',
};

const gap = {
  findingId: 'finding-1',
  dimension: 'Encryption',
  finding: 'Data is not encrypted with a customer-managed key.',
  policyCitation: 'NIST 800-171 3.13.16',
  framework: 'NIST 800-171',
  severity: 'high' as const,
  isMitigatable: true,
};

function results(): AnalysisOutput {
  return {
    frameworkVerdicts: [],
    gaps: [gap],
    strengths: [],
    costOptimizations: [],
    roiAnalysis: {
      remediationCost: '',
      riskReduction: '',
      productivityGains: '',
      timeToValue: '',
    },
    frameworkOverlap: [],
  };
}

let restore: () => void;
let sentBack: Parameters<typeof deps.commitSendBackAction> | undefined;
let override: Parameters<typeof deps.commitOverrideAction> | undefined;
let note: Parameters<typeof deps.commitReviewNoteAction> | undefined;

beforeEach(() => {
  restore?.();
  restore = snapshot(deps);
  sentBack = undefined;
  override = undefined;
  note = undefined;
  deps.getEvaluationStatus = async () => ({ ...status });
  deps.getReviewStatus = async () => 'in_review';
  deps.getOriginalSnapshot = async () => results();
  deps.getEvaluationResults = async () => results();
  deps.listDispositions = async () => [];
  deps.commitSendBackAction = async (...args) => {
    sentBack = args;
  };
  deps.commitOverrideAction = async (...args) => {
    override = args;
  };
  deps.commitReviewNoteAction = async (...args) => {
    note = args;
  };
  return () => restore();
});

test('send back atomically records actor, reason, posture, and rejected state', async () => {
  const result = await sendBackEvaluation(
    'e1',
    { actor: 'reviewer-9', at: '2024-02-02T00:00:00.000Z' },
    { reason: 'needs a fresh assessment' }
  );
  assert.equal(result.reviewStatus, 'rejected');
  assert.equal(result.sentBackBy, 'reviewer-9');
  assert.ok(sentBack);
  assert.equal(sentBack[0], 'e1');
  assert.equal(sentBack[1], 'reviewer-9');
  assert.equal(sentBack[3], 'needs a fresh assessment');
  assert.equal((deps as Record<string, unknown>).deleteEvaluation, undefined);
});

test('override requires justification and records verified actor with matrices', async () => {
  await assert.rejects(
    () => overrideVerdict('e1', { actor: 'r1' }, {
      verdict: 'approved',
      justification: '   ',
    }),
    JustificationRequiredError
  );
  assert.equal(override, undefined);

  const result = await overrideVerdict(
    'e1',
    { actor: 'reviewer-9', at: '2024-03-03T00:00:00.000Z' },
    { verdict: 'conditionally_approved', justification: 'AO accepted the posture' }
  );
  assert.equal(result.overriddenBy, 'reviewer-9');
  assert.ok(override);
  const overrideArgs = override as unknown as Parameters<
    typeof deps.commitOverrideAction
  >;
  assert.equal(overrideArgs[1].overriddenBy, 'reviewer-9');
  assert.equal(overrideArgs[1].justification, 'AO accepted the posture');
});

test('note records server-established author through the atomic writer', async () => {
  const result = await addReviewNote(
    'e1',
    { actor: 'author-1', at: '2024-04-04T00:00:00.000Z' },
    { note: 'Confirmed with the AO.' }
  );
  assert.equal(result.note.author, 'author-1');
  assert.ok(note);
  assert.equal(note[1].author, 'author-1');
  assert.equal(note[1].note, 'Confirmed with the AO.');
});

test('empty note is rejected before a transaction', async () => {
  await assert.rejects(
    () => addReviewNote('e1', { actor: 'a1' }, { note: '   ' }),
    EmptyNoteError
  );
  assert.equal(note, undefined);
});

test('missing evaluation returns not found', async () => {
  deps.getEvaluationStatus = async () => null;
  await assert.rejects(
    () => sendBackEvaluation('missing', { actor: 'r1' }),
    EvaluationNotFoundError
  );
});

test('terminal reviews reject every evaluation-level mutation', async () => {
  for (const reviewStatus of ['published', 'rejected'] as const) {
    deps.getReviewStatus = async () => reviewStatus;
    await assert.rejects(
      () => addReviewNote('e1', { actor: 'reviewer-9' }, { note: 'late edit' }),
      ReviewNotMutableError
    );
  }
  assert.equal(note, undefined);
});
