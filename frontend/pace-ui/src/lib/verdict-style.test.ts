/**
 * Tests for the verdict -> style mapping (pure, node env — no jsdom).
 *
 * An ABSENT/unknown verdict renders a neutral "Unknown" and never "Approved"
 * (PCSR F32).
 */

import { describe, it, expect } from 'vitest';
import { verdictStyle } from './verdict-style';

describe('verdictStyle', () => {
  it('maps the three known verdicts to their labels', () => {
    expect(verdictStyle('approved').label).toBe('Approved');
    expect(verdictStyle('conditionally_approved').label).toBe('Conditional');
    expect(verdictStyle('not_approved').label).toBe('Not Approved');
  });

  it('renders Unknown (neutral) for an absent verdict', () => {
    const style = verdictStyle(undefined as never);
    expect(style.label).toBe('Unknown');
    expect(style.chip).not.toMatch(/emerald|red|amber/);
  });

  it('renders Unknown for an unknown verdict string', () => {
    expect(verdictStyle('garbage' as never).label).toBe('Unknown');
    expect(verdictStyle('constructor' as never).label).toBe('Unknown');
    expect(verdictStyle(null as never).label).toBe('Unknown');
  });

  it('keeps Approved only for the value approved', () => {
    expect(verdictStyle('approved').label).toBe('Approved');
  });
});
