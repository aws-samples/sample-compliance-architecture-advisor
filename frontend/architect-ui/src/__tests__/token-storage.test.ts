// @vitest-environment jsdom
//
// Security regression for #32: the auth client must not persist
// access/refresh tokens, and must keep the session out of localStorage
// (XSS-exfiltratable, long-lived). It lives in sessionStorage instead.
import { describe, it, expect, vi, beforeEach } from 'vitest'
import {
  createAuthClient,
  resolveApiBaseUrl,
  SAME_ORIGIN_API_SENTINEL,
} from '@shared/auth'

// A minimal, decodable JWT with a cognito:groups claim.
function fakeJwt(groups: string[]): string {
  const header = btoa(JSON.stringify({ alg: 'none' }))
  const payload = btoa(JSON.stringify({ 'cognito:groups': groups }))
  return `${header}.${payload}.sig`
}

const KEY = 'forge_auth'

function newClient() {
  return createAuthClient({
    apiUrl: '',
    provider: 'cognito',
    requiredGroup: null,
    storageKey: KEY,
  })
}

describe('#32 token storage hardening', () => {
  beforeEach(() => {
    localStorage.clear()
    sessionStorage.clear()
    vi.restoreAllMocks()
  })

  it('does not persist access or refresh tokens on sign-in', async () => {
    const idToken = fakeJwt(['forge-internal'])
    globalThis.fetch = vi.fn().mockResolvedValue({
      ok: true,
      json: async () => ({
        username: 'alice',
        idToken,
        accessToken: 'ACCESS-should-not-persist', // pragma: allowlist secret
        refreshToken: 'REFRESH-should-not-persist', // pragma: allowlist secret
      }),
    }) as any

    await newClient().signIn('alice', 'pw')

    const dump = (sessionStorage.getItem(KEY) ?? '') + (localStorage.getItem(KEY) ?? '')
    expect(dump).not.toContain('ACCESS-should-not-persist')
    expect(dump).not.toContain('REFRESH-should-not-persist')
    expect(dump).not.toContain('refreshToken')
    expect(dump).not.toContain('accessToken')
  })

  it('stores the session in sessionStorage, never localStorage', async () => {
    const idToken = fakeJwt(['forge-internal'])
    globalThis.fetch = vi.fn().mockResolvedValue({
      ok: true,
      json: async () => ({ username: 'alice', idToken }),
    }) as any

    const client = newClient()
    await client.signIn('alice', 'pw')

    expect(sessionStorage.getItem(KEY)).toBeTruthy()
    expect(localStorage.getItem(KEY)).toBeNull()
    expect(client.getIdToken()).toBe(idToken)
    expect(client.getUsername()).toBe('alice')
  })

  it('signOut clears the session from both stores', async () => {
    const idToken = fakeJwt(['forge-internal'])
    globalThis.fetch = vi.fn().mockResolvedValue({
      ok: true,
      json: async () => ({ username: 'alice', idToken }),
    }) as any

    const client = newClient()
    await client.signIn('alice', 'pw')
    // Simulate a stale pre-#32 token squatting in localStorage.
    localStorage.setItem(KEY, JSON.stringify({ username: 'x', idToken: 'stale', groups: [] })) // pragma: allowlist secret

    await client.signOut()

    expect(sessionStorage.getItem(KEY)).toBeNull()
    expect(localStorage.getItem(KEY)).toBeNull()
    expect(client.getIdToken()).toBeNull()
  })
})

describe('#126 proactive token-expiry', () => {
  beforeEach(() => {
    sessionStorage.clear()
    localStorage.clear()
  })

  function withExp(secondsFromNow: number): string {
    const header = btoa(JSON.stringify({ alg: 'none' }))
    const payload = btoa(JSON.stringify({
      exp: Math.floor(Date.now() / 1000) + secondsFromNow,
      'cognito:groups': [],
    }))
    return `${header}.${payload}.sig`
  }

  function client() {
    return createAuthClient({
      apiUrl: '', provider: 'cognito', requiredGroup: null, storageKey: KEY,
    })
  }

  it('isTokenExpired is true with no session', () => {
    expect(client().isTokenExpired()).toBe(true)
  })

  it('isTokenExpired is false for a far-future exp', () => {
    sessionStorage.setItem(KEY, JSON.stringify({ username: 'a', idToken: withExp(3600), groups: [] }))
    expect(client().isTokenExpired()).toBe(false)
  })

  it('isTokenExpired is true for a past exp', () => {
    sessionStorage.setItem(KEY, JSON.stringify({ username: 'a', idToken: withExp(-60), groups: [] }))
    expect(client().isTokenExpired()).toBe(true)
  })
})


describe('production API base resolution', () => {
  it('forces same-origin even when a local .env contains another API URL', () => {
    expect(resolveApiBaseUrl(SAME_ORIGIN_API_SENTINEL)).toBe('')
  })

  it('preserves an explicit nonempty API URL for local development', () => {
    expect(resolveApiBaseUrl('https://api.example.com')).toBe(
      'https://api.example.com',
    )
  })
})
