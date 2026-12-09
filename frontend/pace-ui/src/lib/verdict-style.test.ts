/**
 * Tests for the verdict -> style mapping (pure, node env — no jsdom).
 *
 * The headline guard: an ABSENT/unknown verdict must fall back to `approved`,
 * NOT `not_approved`. A missing per-framework matrix key means that framework
 * has no OPEN findings (all excluded) — `approved` under the canonical rule —
 * and must never render as the most alarming "Not Approved" (Req 8.3).
 */

import { describe, it, expect } from 'vitest';
import { verdictStyle } from './verdict-style';

describe('verdictStyle', () => {
  it('maps the three known verdicts to their labels', () => {
    expect(verdictStyle('approved').label).toBe('Approved');
    expect(verdictStyle('conditionally_approved').label).toBe('Conditional');
    expect(verdictStyle('not_approved').label).toBe('Not Approved');
  });

  it('falls back to Approved (not Not Approved) for an absent verdict', () => {
    // A missing matrix key (all findings excluded) must read as Approved.
    expect(verdictStyle(undefined as never).label).toBe('Approved');
  });

  it('falls back to Approved for an unknown verdict string', () => {
    expect(verdictStyle('garbage' as never).label).toBe('Approved');
  });
});
