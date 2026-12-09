// Any-of login gate (reviewer role can ENTER PACE).
//
// The PACE UI login gate must admit EITHER `forge-pace-admin` OR
// `forge-pace-reviewer`. This is an ENTRY gate only — it grants no
// powers. The fine-grained authorization (only admins run evaluations,
// only reviewers adjudicate/publish) is enforced SERVER-SIDE against the
// verified JWT claims and is NOT exercised here. These tests pin:
//   - a reviewer-only user passes the PACE gate;
//   - an admin-only user passes;
//   - a user with neither is denied, and the message lists both groups;
//   - the null gate (ArchitectIQ) admits any authenticated user.
//
// The pure predicate `isGroupAllowed` and `AccessDeniedError` are tested
// here directly (default node env, no jsdom). The full client is driven
// through signIn under jsdom in login-gate.client.test.ts.
import { describe, it, expect } from 'vitest';
import { isGroupAllowed, AccessDeniedError } from '@shared/auth';
// Mirror the acceptable set rather than importing ../lib/auth, which
// touches import.meta.env (Vite-only) — keeps this file node-pure.
const REQUIRED_GROUPS = ['forge-pace-admin', 'forge-pace-reviewer'];

const ADMIN = 'forge-pace-admin';
const REVIEWER = 'forge-pace-reviewer';

describe('isGroupAllowed — any-of entry gate (pure)', () => {
  it('admits a reviewer-only user to PACE', () => {
    expect(isGroupAllowed([REVIEWER], REQUIRED_GROUPS)).toBe(true);
  });

  it('admits an admin-only user to PACE', () => {
    expect(isGroupAllowed([ADMIN], REQUIRED_GROUPS)).toBe(true);
  });

  it('admits a user holding both roles', () => {
    expect(isGroupAllowed([ADMIN, REVIEWER], REQUIRED_GROUPS)).toBe(true);
  });

  it('denies a user with neither role', () => {
    expect(isGroupAllowed(['forge-internal'], REQUIRED_GROUPS)).toBe(false);
    expect(isGroupAllowed([], REQUIRED_GROUPS)).toBe(false);
    expect(isGroupAllowed(undefined, REQUIRED_GROUPS)).toBe(false);
  });

  it('null gate (ArchitectIQ) admits any authenticated user', () => {
    // requiredGroup: null normalizes to [] — the empty gate.
    expect(isGroupAllowed([], [])).toBe(true);
    expect(isGroupAllowed(['anything'], [])).toBe(true);
    expect(isGroupAllowed(undefined, [])).toBe(true);
  });
});

describe('AccessDeniedError — message lists every acceptable group', () => {
  it('ldap: lists both PACE groups as any-of', () => {
    const err = new AccessDeniedError('ldap', REQUIRED_GROUPS);
    expect(err.name).toBe('AccessDeniedError');
    expect(err.message).toContain(ADMIN);
    expect(err.message).toContain(REVIEWER);
    expect(err.message).toMatch(/one of/i);
  });

  it('cognito: lists both PACE groups', () => {
    const err = new AccessDeniedError('cognito', REQUIRED_GROUPS);
    expect(err.message).toContain(ADMIN);
    expect(err.message).toContain(REVIEWER);
  });

  it('tolerates a single-string group (backward compatible)', () => {
    const err = new AccessDeniedError('ldap', ADMIN);
    expect(err.message).toContain(ADMIN);
    expect(err.message).not.toMatch(/one of/i);
  });
});
