import { getIdToken, isTokenExpired, signOut, buildExpiredUrl, API_URL } from '../auth'

function authHeaders(): Record<string, string> {
  const token = getIdToken()
  return token ? { Authorization: `Bearer ${token}` } : {}
}

// Proactive session-continuity check (#126): if the id token has already
// expired, redirect to re-auth before firing a request that will 401.
function redirectIfExpired(): void {
  if (isTokenExpired()) {
    signOut()
    window.location.href = buildExpiredUrl(import.meta.env.BASE_URL)
    throw new Error('Session expired. Please sign in again.')
  }
}

async function authFetch(url: string, opts: RequestInit = {}): Promise<Response> {
  redirectIfExpired()
  let res: Response
  try {
    res = await fetch(url, opts)
  } catch {
    throw new Error('Network error. Please check your connection.')
  }
  if (res.status === 401) {
    signOut()
    // Reload within the SPA base path — the app renders its Login
    // component when no session is present. `/login` doesn't exist
    // as an S3 key or a route. Out-of-router redirect, so the prefix
    // is derived from Vite's `base` (BASE_URL), never hardcoded (#107).
    window.location.href = buildExpiredUrl(import.meta.env.BASE_URL)
    throw new Error('Session expired. Please sign in again.')
  }
  if (!res.ok) {
    const body = await res.text()
    let message = `Request failed (${res.status})`
    try {
      const parsed = JSON.parse(body)
      if (parsed.error) message = parsed.error
    } catch { /* not JSON */ }
    throw new Error(message)
  }
  return res
}

interface WorkloadInput {
  customerName: string
  workloadName: string
  workloadDescription: string
}

export async function submitWorkload(data: WorkloadInput) {
  const res = await authFetch(`${API_URL}/api/architect/workload`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', ...authHeaders() },
    body: JSON.stringify(data),
  })
  return res.json()
}

export async function getArchitecture(requestId: string) {
  const res = await authFetch(`${API_URL}/api/architect/architecture/${requestId}`, {
    headers: authHeaders(),
  })
  return res.json()
}

export async function generateCfn(requestId: string) {
  const res = await authFetch(`${API_URL}/api/architect/generate-cfn`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', ...authHeaders() },
    body: JSON.stringify({ requestId }),
  })
  return res.json()
}

export async function listRequests() {
  const res = await authFetch(`${API_URL}/api/architect/admin/requests`, {
    headers: authHeaders(),
  })
  return res.json()
}
