import { describe, it, expect } from 'vitest';
import {
  resolvePublishPhase,
  isPublishTerminal,
  shouldPollPublish,
  type PublishPhase,
} from './publish-progress';

describe('resolvePublishPhase', () => {
  it('is idle before a publish is initiated', () => {
    expect(
      resolvePublishPhase({
        initiated: false,
        reviewStatus: 'pending_review',
        status: 'pending_review',
      }),
    ).toBe('idle');
  });

  it('is publishing once initiated while reviewStatus is approving/in_review', () => {
    // in_review (the review lifecycle while the worker runs) → still publishing
    expect(
      resolvePublishPhase({
        initiated: true,
        reviewStatus: 'in_review',
        status: 'pending_review',
      }),
    ).toBe('publishing');

    // reviewStatus not yet advanced at all → still publishing
    expect(
      resolvePublishPhase({
        initiated: true,
        reviewStatus: 'pending_review',
        status: 'pending_review',
      }),
    ).toBe('publishing');
  });

  it('is published once reviewStatus reaches published (done)', () => {
    expect(
      resolvePublishPhase({
        initiated: true,
        reviewStatus: 'published',
        status: 'pending_review',
      }),
    ).toBe('published');
  });

  it('is failed when the assessment status goes failed before publishing', () => {
    expect(
      resolvePublishPhase({
        initiated: true,
        reviewStatus: 'in_review',
        status: 'failed',
      }),
    ).toBe('failed');
  });

  it('treats published as terminal-success even if a failure signal co-occurs', () => {
    expect(
      resolvePublishPhase({
        initiated: true,
        reviewStatus: 'published',
        status: 'failed',
      }),
    ).toBe('published');
  });

  it('reports published even without the initiated flag (resumed/refetched page)', () => {
    expect(
      resolvePublishPhase({
        initiated: false,
        reviewStatus: 'published',
        status: 'complete',
      }),
    ).toBe('published');
  });

  it('tolerates missing status/reviewStatus', () => {
    expect(
      resolvePublishPhase({
        initiated: true,
        reviewStatus: undefined,
        status: undefined,
      }),
    ).toBe('publishing');
    expect(
      resolvePublishPhase({
        initiated: false,
        reviewStatus: null,
        status: null,
      }),
    ).toBe('idle');
  });
});

describe('isPublishTerminal', () => {
  it('is terminal only for published/failed', () => {
    const terminal: PublishPhase[] = ['published', 'failed'];
    const nonTerminal: PublishPhase[] = ['idle', 'publishing'];
    for (const p of terminal) expect(isPublishTerminal(p)).toBe(true);
    for (const p of nonTerminal) expect(isPublishTerminal(p)).toBe(false);
  });
});

describe('shouldPollPublish', () => {
  it('polls only while publishing', () => {
    expect(shouldPollPublish('publishing')).toBe(true);
    expect(shouldPollPublish('idle')).toBe(false);
    expect(shouldPollPublish('published')).toBe(false);
    expect(shouldPollPublish('failed')).toBe(false);
  });
});
