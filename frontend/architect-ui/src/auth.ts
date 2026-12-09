// Architect UI auth — delegates to @shared/auth.
//
// No required group gate — any authenticated user can access Architect.

import { createAuthClient, resolveApiBaseUrl } from '@shared/auth';
import type { AuthUser } from '@shared/auth';

export type { AuthUser };

// --- #107: derive the deploy prefix instead of hardcoding '/architect/'. ---
// Vite injects its `base` (vite.config.ts) as import.meta.env.BASE_URL, so
// these stay correct if the app is ever mounted under a different prefix.
// Same two roles that were fixed in pace-ui: the api-client redirect and the
// callbackPath below.

/** Normalize a base to a prefix carrying exactly one trailing slash. Pure. */
export function baseRoot(base: string): string {
  const b = (base || '/').replace(/\/+$/, '');
  return b === '' ? '/' : `${b}/`;
}

/** Join Vite's BASE_URL with an app-relative path. Pure — no globals. */
export function joinBasePath(base: string, path: string): string {
  return baseRoot(base) + path.replace(/^\/+/, '');
}

/**
 * Build the SPA-root URL carrying the session-expired flag. The app renders
 * its Login component when no session is present, so the redirect targets the
 * base itself — `/login` exists neither as a route nor as an S3 key. Pure.
 */
export function buildExpiredUrl(base: string): string {
  return `${baseRoot(base)}?expired=1`;
}

export const API_URL = resolveApiBaseUrl(import.meta.env.VITE_API_URL);

const client = createAuthClient({
  apiUrl: API_URL,
  provider: import.meta.env.VITE_AUTH_PROVIDER ?? 'ldap',
  requiredGroup: null,
  storageKey: 'forge_auth',
  hostedUiUrl: import.meta.env.VITE_HOSTED_UI_URL ?? '',
  userPoolClientId: import.meta.env.VITE_USER_POOL_CLIENT_ID ?? '',
  callbackPath: joinBasePath(import.meta.env.BASE_URL, 'auth/callback'),
});

// Purge tokens left in localStorage by older builds (#32). Pre-#32
// code kept the session — and legacy `arch_*` keys — in localStorage,
// where any XSS could read them for the token's lifetime. We no longer
// migrate them forward: a one-time re-login is cheap and guarantees no
// long-lived token survives in localStorage.
(function purgeLegacyLocalStorage() {
  try {
    localStorage.removeItem('forge_auth');
    localStorage.removeItem('arch_user');
    localStorage.removeItem('arch_id_token');
  } catch {
    /* no window (SSR/test) */
  }
})();

export const signIn = client.signIn;
export const signOut = client.signOut;
export const getIdToken = client.getIdToken;
export const isTokenExpired = client.isTokenExpired;
export const getGroups = client.getGroups;
export const getUsername = client.getUsername;

// Synchronous — callers (main.tsx) read it in useState initializers.
export function getCurrentUser(): string | null {
  return getUsername();
}
