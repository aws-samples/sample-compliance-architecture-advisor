// @vitest-environment jsdom
//
// Any-of login gate on the shared auth client (lives here because
// architect-ui carries the jsdom dev-dependency; pace-ui is node-only).
//
// Exercises the SHARED client the way PACE configures it — an any-of
// group gate admitting EITHER `forge-pace-admin` OR `forge-pace-reviewer`
// — and confirms the null gate (how THIS app, ArchitectIQ, is configured)
// still admits any authenticated user. This is an ENTRY gate only: it
// grants no powers, and server-side authz still governs what each role
// may DO (run vs. adjudicate/publish). The pure-predicate coverage lives
// in pace-ui/src/__tests__/login-gate.test.ts.
import { describe, it, expect, vi, beforeEach } from 'vitest'
import { createAuthClient, AccessDeniedError } from '@shared/auth'

const KEY = 'forge_auth_gate_test'
const ADMIN = 'forge-pace-admin'
const REVIEWER = 'forge-pace-reviewer'
const PACE_GROUPS = [ADMIN, REVIEWER]

function fakeJwt(groups: string[]): string {
  const header = btoa(JSON.stringify({ alg: 'none' }))
  const payload = btoa(JSON.stringify({ 'cognito:groups': groups }))
  return `${header}.${payload}.sig`
}

function paceClient() {
  return createAuthClient({
    apiUrl: '',
    provider: 'cognito',
    requiredGroup: PACE_GROUPS,
    storageKey: KEY,
  })
}

function architectClient() {
  // How ArchitectIQ configures itself: null gate = any authenticated user.
  return createAuthClient({
    apiUrl: '',
    provider: 'cognito',
    requiredGroup: null,
    storageKey: KEY,
  })
}

function mockLogin(groups: string[]) {
  globalThis.fetch = vi.fn().mockResolvedValue({
    ok: true,
    json: async () => ({ username: 'u', idToken: fakeJwt(groups), groups }),
  }) as unknown as typeof fetch
}

describe('PACE any-of entry gate (shared client)', () => {
  beforeEach(() => {
    sessionStorage.clear()
    localStorage.clear()
    vi.restoreAllMocks()
  })

  it('admits a reviewer-only user', async () => {
    mockLogin([REVIEWER])
    const user = await paceClient().signIn('u', 'pw')
    expect(user.groups).toContain(REVIEWER)
  })

  it('admits an admin-only user', async () => {
    mockLogin([ADMIN])
    const user = await paceClient().signIn('u', 'pw')
    expect(user.groups).toContain(ADMIN)
  })

  it('denies a user with neither role, listing both groups', async () => {
    mockLogin(['forge-internal'])
    let caught: unknown
    try {
      await paceClient().signIn('u', 'pw')
    } catch (e) {
      caught = e
    }
    expect(caught).toBeInstanceOf(AccessDeniedError)
    expect((caught as Error).message).toContain(ADMIN)
    expect((caught as Error).message).toContain(REVIEWER)
  })

  it('getCurrentUser returns null for a stored reviewerless session', async () => {
    sessionStorage.setItem(
      KEY,
      JSON.stringify({ username: 'u', idToken: fakeJwt(['forge-internal']), groups: ['forge-internal'] }),
    )
    expect(await paceClient().getCurrentUser()).toBeNull()
  })
})

describe('ArchitectIQ null gate (unchanged by the shared type widening)', () => {
  beforeEach(() => {
    sessionStorage.clear()
    localStorage.clear()
    vi.restoreAllMocks()
  })

  it('admits any authenticated user regardless of groups', async () => {
    mockLogin(['forge-internal'])
    const user = await architectClient().signIn('u', 'pw')
    expect(user.username).toBe('u')
  })

  it('admits a user with no groups at all', async () => {
    mockLogin([])
    const user = await architectClient().signIn('u', 'pw')
    expect(user.groups).toEqual([])
  })
})
