// Unified FORGE auth client.
//
// Handles the Cognito username and password flow (POST /auth/login).
// Both UIs import from here. Configuration (required group, storage
// key) is injected via AuthConfig.

export const SAME_ORIGIN_API_SENTINEL = '__SAME_ORIGIN__';

/** Resolve the build-time API setting without letting a local .env override production. */
export function resolveApiBaseUrl(value: string | undefined): string {
  return value === SAME_ORIGIN_API_SENTINEL ? '' : (value ?? '');
}

export interface AuthUser {
  username: string;
  groups: string[];
  userId?: string;
}

/** The only supported auth provider. */
export type AuthProvider = 'cognito';

export interface AuthConfig {
  /** Base URL for API calls (empty string = same origin). */
  apiUrl: string;
  /** Auth provider. Only 'cognito' is supported. */
  provider: AuthProvider;
  /**
   * Cognito group(s) that gate ENTRY to the app (null = no gate).
   *
   * A single string requires exactly that group; a string[] means
   * "any of these" (the user needs at least one). This is a LOGIN gate
   * only — who may ENTER the app. It grants no powers on its own: the
   * fine-grained authorization (who may run, adjudicate, or publish)
   * is enforced server-side against the verified JWT claims. Widening
   * this set just lets an already-authorized role reach its features.
   */
  requiredGroup: string | string[] | null;
  /** localStorage key prefix to avoid collisions between UIs. */
  storageKey: string;
}

// Only the id token is persisted, and only in sessionStorage.
//
// - The access/refresh tokens are never read anywhere in either UI, so
//   we do not persist them at all — the long-lived refresh token was
//   the highest-value XSS exfiltration target (#32).
// - sessionStorage (not localStorage) keeps what remains scoped to the
//   tab and cleared when it closes, shrinking the blast radius of an
//   injected script versus a token that lives forever and across tabs.
//   Full elimination (httpOnly cookies + silent refresh) is larger
//   backend work; this is the "reduce exposure now" step.
interface StoredAuth {
  username: string;
  idToken: string;
  groups: string[];
}

// The one place the storage mechanism is chosen. Kept in sync with the
// landing page's inline redirect check (frontend/landing/index.html).
const authStore: Storage | undefined =
  typeof window !== 'undefined' ? window.sessionStorage : undefined;

function decodeGroups(idToken: string): string[] {
  try {
    const payload = idToken.split('.')[1];
    const json = JSON.parse(
      atob(payload.replace(/-/g, '+').replace(/_/g, '/')),
    );
    const claim = json['cognito:groups'];
    return Array.isArray(claim) ? claim : [];
  } catch {
    return [];
  }
}

function decodeClaims(idToken: string): Record<string, unknown> {
  try {
    const payload = idToken.split('.')[1];
    return JSON.parse(
      atob(payload.replace(/-/g, '+').replace(/_/g, '/')),
    );
  } catch {
    return {};
  }
}

export class AccessDeniedError extends Error {
  constructor(_provider: AuthProvider, group: string | string[]) {
    // Tolerate both the single-group and any-of forms. The message
    // lists every acceptable group so the user knows all the ways in.
    const groups = Array.isArray(group) ? group : [group];
    const list = groups.map((g) => `\`${g}\``).join(', ');
    const noun = groups.length > 1 ? 'one of' : '';
    const how = `Ask an admin to add you to ${noun ? `one of these Cognito groups: ${list}` : `the ${list} Cognito group`}.`;
    super(`Your account doesn't have access. ${how}`);
    this.name = 'AccessDeniedError';
  }
}

/**
 * Pure predicate for the entry gate: does the user hold at least one
 * acceptable group? An empty `requiredGroups` means no gate (everyone
 * authenticated passes). Extracted so it is node-testable without jsdom.
 */
export function isGroupAllowed(
  userGroups: string[] | undefined,
  requiredGroups: string[],
): boolean {
  if (requiredGroups.length === 0) return true;
  return (userGroups ?? []).some((g) => requiredGroups.includes(g));
}

export function createAuthClient(config: AuthConfig) {
  const { apiUrl, provider: _provider, requiredGroup, storageKey } = config;

  // Normalize the gate to an array once: null → no gate ([]), a single
  // string → [string], a string[] → itself ("any of these").
  const requiredGroups =
    requiredGroup == null
      ? []
      : Array.isArray(requiredGroup)
        ? requiredGroup
        : [requiredGroup];

  function readStored(): StoredAuth | null {
    try {
      const raw = authStore?.getItem(storageKey);
      return raw ? (JSON.parse(raw) as StoredAuth) : null;
    } catch {
      return null;
    }
  }

  function writeStored(s: StoredAuth) {
    authStore?.setItem(storageKey, JSON.stringify(s));
  }

  function clearStored() {
    authStore?.removeItem(storageKey);
    // Belt-and-suspenders: purge any token left in localStorage by a
    // pre-#32 build so an old id/refresh token can't linger there.
    try {
      window.localStorage.removeItem(storageKey);
    } catch {
      /* no window (SSR/test) */
    }
  }

  function assertGroup(groups: string[]): void {
    if (!isGroupAllowed(groups, requiredGroups)) {
      throw new AccessDeniedError(_provider, requiredGroups);
    }
  }

  async function signIn(
    username: string,
    password: string,
  ): Promise<AuthUser> {
    const res = await fetch(`${apiUrl}/auth/login`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ username, password }),
    });
    const data = await res.json();
    if (!res.ok) {
      throw new Error(data.error || 'Login failed');
    }

    const groups: string[] =
      data.groups ?? decodeGroups(data.idToken) ?? [];

    assertGroup(groups);

    // Deliberately does NOT persist data.accessToken / data.refreshToken.
    writeStored({
      username: data.username,
      idToken: data.idToken,
      groups,
    });

    return { username: data.username, groups };
  }

  async function signOut(): Promise<void> {
    clearStored();
  }

  async function getCurrentUser(): Promise<AuthUser | null> {
    const s = readStored();
    if (!s) return null;
    if (!isGroupAllowed(s.groups, requiredGroups)) return null;
    return { username: s.username, groups: s.groups };
  }

  function getIdToken(): string | null {
    return readStored()?.idToken ?? null;
  }

  // True when there is no session, or the stored id token's `exp` has
  // passed (30s skew). Lets the API client detect an expired session
  // proactively and redirect cleanly instead of firing a request that
  // is guaranteed to 401 (#126). We can't silently refresh: #32
  // deliberately stopped persisting the refresh token for XSS safety,
  // and the password login flow returns no refresh token we store.
  function isTokenExpired(): boolean {
    const token = readStored()?.idToken;
    if (!token) return true;
    const exp = decodeClaims(token).exp;
    if (typeof exp !== 'number') return false; // can't tell → assume valid
    return Date.now() >= exp * 1000 - 30_000;
  }

  function getUsername(): string | null {
    return readStored()?.username ?? null;
  }

  function getGroups(): string[] {
    const s = readStored();
    if (!s?.idToken) return [];
    return decodeGroups(s.idToken);
  }

  return {
    signIn,
    signOut,
    getCurrentUser,
    getIdToken,
    getUsername,
    getGroups,
    isTokenExpired,
  };
}
