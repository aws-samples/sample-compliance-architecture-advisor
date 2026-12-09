import { describe, it, expect } from 'vitest';
import {
  isValidatedService,
  isPendingReview,
} from './dashboard-filters';

// Regression guard for the review-split bug: a published eval carries
// `reviewStatus === 'published'` while its assessment `status` stays
// `'pending_review'`. Before the fix it fell through both dashboard lists
// (not in Pending Review, not in Validated Services). These tests pin the
// shared predicates so a published eval lands in Validated Services exactly
// once and never also in Pending Review.

describe('isValidatedService', () => {
  it('counts a legacy finished assessment (status === complete)', () => {
    expect(isValidatedService({ status: 'complete' })).toBe(true);
  });

  it('counts a review-published eval (reviewStatus === published)', () => {
    // The fix: status stays pending_review for a published eval.
    expect(
      isValidatedService({ status: 'pending_review', reviewStatus: 'published' }),
    ).toBe(true);
  });

  it('does NOT count a pending_review (unpublished) eval', () => {
    expect(
      isValidatedService({ status: 'pending_review', reviewStatus: 'pending_review' }),
    ).toBe(false);
  });

  it('does NOT count an in_review eval', () => {
    expect(
      isValidatedService({ status: 'pending_review', reviewStatus: 'in_review' }),
    ).toBe(false);
  });

  it('does NOT count an eval with neither signal', () => {
    expect(isValidatedService({ status: 'processing' })).toBe(false);
    expect(isValidatedService({})).toBe(false);
  });

  it('yields one truthy result for an eval that is both complete AND published (no double-list)', () => {
    // A single predicate per eval → one row; the `||` cannot produce two.
    expect(
      isValidatedService({ status: 'complete', reviewStatus: 'published' }),
    ).toBe(true);
  });
});

describe('isPendingReview', () => {
  it('counts pending_review and in_review', () => {
    expect(isPendingReview({ reviewStatus: 'pending_review' })).toBe(true);
    expect(isPendingReview({ reviewStatus: 'in_review' })).toBe(true);
  });

  it('does NOT count a published eval (so it never appears in both lists)', () => {
    expect(isPendingReview({ status: 'pending_review', reviewStatus: 'published' })).toBe(false);
  });

  it('does NOT count a rejected or absent reviewStatus', () => {
    expect(isPendingReview({ reviewStatus: 'rejected' })).toBe(false);
    expect(isPendingReview({ status: 'complete' })).toBe(false);
    expect(isPendingReview({})).toBe(false);
  });
});

// Cross-list invariant: the two lists are disjoint for a published eval.
describe('published eval list membership', () => {
  it('is validated and NOT pending (appears exactly once, in Validated Services)', () => {
    const published = { status: 'pending_review', reviewStatus: 'published' };
    expect(isValidatedService(published)).toBe(true);
    expect(isPendingReview(published)).toBe(false);
  });
});
