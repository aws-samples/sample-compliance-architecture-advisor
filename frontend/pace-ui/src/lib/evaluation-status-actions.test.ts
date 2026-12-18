import { describe, it, expect } from 'vitest';
import {
  TERMINAL_STATUSES,
  isTerminalStatus,
  resolveStatusAction,
  reviewPathFor,
} from './evaluation-status-actions';

// Regression guard for the post-assess/remediate-split bug: a finished
// assessment lands in `pending_review` (NOT `complete`). The three UI spots
// that only recognised `complete`/`failed` left the dashboard stuck and hid
// the New Evaluation button. These tests pin the decision logic those spots
// now share.

describe('isTerminalStatus / TERMINAL_STATUSES', () => {
  it('treats complete, failed, AND pending_review as terminal', () => {
    expect(isTerminalStatus('complete')).toBe(true);
    expect(isTerminalStatus('failed')).toBe(true);
    // The fix: pending_review is terminal for the assessment axis.
    expect(isTerminalStatus('pending_review')).toBe(true);
  });

  it('does NOT treat in-flight states as terminal', () => {
    expect(isTerminalStatus('pending')).toBe(false);
    expect(isTerminalStatus('processing')).toBe(false);
  });

  it('is safe for undefined/null (query has no data yet)', () => {
    expect(isTerminalStatus(undefined)).toBe(false);
    expect(isTerminalStatus(null)).toBe(false);
  });

  it('exposes the terminal set explicitly, pending_review included', () => {
    expect([...TERMINAL_STATUSES]).toEqual([
      'complete',
      'pending_review',
      'failed',
    ]);
  });
});

describe('reviewPathFor', () => {
  it('builds the router-relative review path (no /evaluate/ prefix)', () => {
    expect(reviewPathFor('eval-123')).toBe('/evaluations/eval-123/review');
    expect(reviewPathFor('eval-123')).not.toContain('/evaluate/');
  });
});

describe('resolveStatusAction', () => {
  it('on pending_review: clear + route to the review page', () => {
    const action = resolveStatusAction('pending_review', 'eval-123');
    expect(action).toEqual({
      kind: 'ready_for_review',
      reviewPath: '/evaluations/eval-123/review',
    });
  });

  it('on complete: still a plain completion (onComplete), unchanged', () => {
    expect(resolveStatusAction('complete', 'eval-123')).toEqual({
      kind: 'complete',
    });
  });

  it('on failed: still a failure (schedules the clear), unchanged', () => {
    expect(resolveStatusAction('failed', 'eval-123')).toEqual({ kind: 'failed' });
  });

  it('on a query error: failure path even if status is non-terminal', () => {
    expect(resolveStatusAction('processing', 'eval-123', true)).toEqual({
      kind: 'failed',
    });
  });

  it('error dominates a complete status (do not fire onComplete on error)', () => {
    expect(resolveStatusAction('complete', 'eval-123', true)).toEqual({
      kind: 'failed',
    });
  });

  it('on in-flight states: no action (keep showing the stepper)', () => {
    expect(resolveStatusAction('pending', 'eval-123')).toEqual({ kind: 'none' });
    expect(resolveStatusAction('processing', 'eval-123')).toEqual({ kind: 'none' });
    expect(resolveStatusAction(undefined, 'eval-123')).toEqual({ kind: 'none' });
  });
});
