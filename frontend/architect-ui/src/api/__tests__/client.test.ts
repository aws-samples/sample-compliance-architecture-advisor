// @vitest-environment jsdom
import { describe, it, expect, vi, beforeEach } from 'vitest'
import { submitWorkload } from '../client'

globalThis.fetch = vi.fn()

// A decodable id token whose `exp` is far in the future, so the #126
// proactive-expiry guard treats the session as valid and the request
// reaches the fetch mock. (Header/signature are irrelevant — only the
// payload's exp is read client-side.)
function seedValidSession() {
  const future = Math.floor(Date.now() / 1000) + 3600
  const payload = btoa(JSON.stringify({ exp: future, 'cognito:groups': [] }))
  const token = `h.${payload}.sig` // pragma: allowlist secret
  sessionStorage.setItem(
    'forge_auth',
    JSON.stringify({ username: 'test', idToken: token, groups: [] }),
  )
}

describe('API Client', () => {
  beforeEach(() => {
    vi.clearAllMocks()
    localStorage.clear()
    sessionStorage.clear()
    seedValidSession()
  })

  it('submitWorkload throws on network error', async () => {
    ;(globalThis.fetch as any).mockRejectedValueOnce(new Error('Network failure'))

    await expect(
      submitWorkload({
        customerName: 'Test',
        workloadName: 'Test',
        workloadDescription: 'Test',
      })
    ).rejects.toThrow('Network error. Please check your connection.')
  })

  it('authFetch redirects on 401', async () => {
    const originalLocation = window.location.href
    delete (window as any).location
    window.location = { href: originalLocation } as any

    ;(globalThis.fetch as any).mockResolvedValueOnce({
      status: 401,
      ok: false,
    })

    await expect(
      submitWorkload({
        customerName: 'Test',
        workloadName: 'Test',
        workloadDescription: 'Test',
      })
    ).rejects.toThrow('Session expired. Please sign in again.')

    // #107 — the redirect target is DERIVED from Vite's BASE_URL, which is
    // '/' under vitest (the `base: '/architect/'` in vite.config.ts applies to
    // builds, not the test env). So this assertion doubles as a re-hardcoding
    // guard: the previous `'/architect/?expired=1'` literal fails it, and the
    // real per-prefix coverage lives in auth-paths.test.ts.
    expect(window.location.href).toBe('/?expired=1')
    expect(window.location.href).not.toContain('/architect/')
  })

  it('redirects to expired without firing a request when the token is expired (#126)', async () => {
    // Seed an already-expired session (exp in the past).
    const past = Math.floor(Date.now() / 1000) - 60
    const payload = btoa(JSON.stringify({ exp: past, 'cognito:groups': [] }))
    sessionStorage.setItem(
      'forge_auth',
      JSON.stringify({ username: 'test', idToken: `h.${payload}.sig`, groups: [] }), // pragma: allowlist secret
    )
    const originalLocation = window.location.href
    delete (window as any).location
    window.location = { href: originalLocation } as any

    await expect(
      submitWorkload({ customerName: 'T', workloadName: 'T', workloadDescription: 'T' })
    ).rejects.toThrow('Session expired. Please sign in again.')

    // The guard must short-circuit BEFORE any network call.
    expect(globalThis.fetch).not.toHaveBeenCalled()
    expect(window.location.href).toBe('/?expired=1')
  })
})
