import { describe, it, expect } from 'vitest';
import {
  STATUS_POLL_INTERVAL_MS,
  statusRefetchInterval,
} from './useEvaluationStatus';

// The polling predicate is extracted (statusRefetchInterval) so it can be
// exercised directly — this repo's Vitest runs in node with no jsdom, so the
// hook itself cannot be rendered. We pin the terminal-vs-poll contract here.

describe('statusRefetchInterval', () => {
  it('STOPS polling on pending_review (the fix) — same as complete/failed', () => {
    expect(statusRefetchInterval('pending_review')).toBe(false);
    expect(statusRefetchInterval('complete')).toBe(false);
    expect(statusRefetchInterval('failed')).toBe(false);
  });

  it('KEEPS polling at 2000ms on in-flight states', () => {
    expect(statusRefetchInterval('processing')).toBe(STATUS_POLL_INTERVAL_MS);
    expect(statusRefetchInterval('pending')).toBe(STATUS_POLL_INTERVAL_MS);
    expect(STATUS_POLL_INTERVAL_MS).toBe(2000);
  });

  it('polls while status is unknown (no data yet)', () => {
    expect(statusRefetchInterval(undefined)).toBe(STATUS_POLL_INTERVAL_MS);
  });

  it('stops polling when the query is in error, regardless of status', () => {
    expect(statusRefetchInterval('processing', true)).toBe(false);
    expect(statusRefetchInterval(undefined, true)).toBe(false);
  });
});
