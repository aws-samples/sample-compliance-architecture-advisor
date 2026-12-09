// PACE auth — delegates to @shared/auth.
//
// PACE requires `forge-pace-admin` OR `forge-pace-reviewer` (any-of).
// This is the LOGIN gate only — who may ENTER PACE. It grants no new
// powers: the fine-grained authorization (only admins run evaluations,
// only reviewers adjudicate/publish) is enforced SERVER-SIDE against the
// verified JWT claims. Admitting reviewers here just lets a reviewer-only
// user reach the review/adjudication features they are already authorized
// for, instead of being blocked at the door.
// Config values are fetched at runtime from /api/config when the
// build-time VITE_* vars are absent — enabling a single bundle to
// work across partitions without rebuild.

import {
  createAuthClient,
  AccessDeniedError,
  resolveApiBaseUrl,
} from '@shared/auth';
import { getRuntimeConfig, getCachedConfig } from '@shared/runtime-config';
import type { AuthUser, AuthConfig } from '@shared/auth';

export type { AuthUser };
export { AccessDeniedError };

// Any-of entry gate: either role may ENTER PACE. Server-side authz still
// distinguishes what each role may DO (run vs. adjudicate/publish).
export const REQUIRED_GROUPS = ['forge-pace-admin', 'forge-pace-reviewer'];

// --- #107: derive the deploy prefix instead of hardcoding '/evaluate/'. ---
// Vite injects its `base` (vite.config.ts) as import.meta.env.BASE_URL, so
// these stay correct if the app is ever mounted under a different prefix.

/** Join Vite's BASE_URL with an app-relative path. Pure — no globals. */
export function joinBasePath(base: string, path: string): string {
  const b = (base || '/').replace(/\/+$/, '');
  const p = path.replace(/^\/+/, '');
  return `${b}/${p}`;
}

/** Build the out-of-router signin URL, preserving where the user was. Pure. */
export function buildSigninUrl(
  base: string,
  pathname: string,
  search: string,
): string {
  const returnUrl = encodeURIComponent(pathname + search);
  return `${joinBasePath(base, 'auth/signin')}?returnTo=${returnUrl}`;
}

export function getApiBaseUrl(): string {
  return resolveApiBaseUrl(import.meta.env.VITE_API_URL);
}

function buildConfig(): AuthConfig {
  const rc = getCachedConfig();
  return {
    apiUrl: getApiBaseUrl(),
    provider: rc?.authProvider ?? import.meta.env.VITE_AUTH_PROVIDER ?? 'cognito',
    requiredGroup: REQUIRED_GROUPS,
    storageKey: 'forge_auth',
    hostedUiUrl: rc?.hostedUiUrl ?? import.meta.env.VITE_HOSTED_UI_URL ?? '',
    userPoolClientId: rc?.userPoolClientId ?? import.meta.env.VITE_USER_POOL_CLIENT_ID ?? '',
    callbackPath: joinBasePath(import.meta.env.BASE_URL, 'auth/callback'),
  };
}

export const AUTH_PROVIDER: string =
  import.meta.env.VITE_AUTH_PROVIDER ?? 'cognito';

let _client = createAuthClient(buildConfig());

export async function ensureConfig(): Promise<void> {
  await getRuntimeConfig(getApiBaseUrl());
  _client = createAuthClient(buildConfig());
}

export const signIn: typeof _client.signIn = (...args) => _client.signIn(...args);
export const signOut: typeof _client.signOut = (...args) => _client.signOut(...args);
export const getCurrentUser: typeof _client.getCurrentUser = (...args) => _client.getCurrentUser(...args);
export const getIdToken: typeof _client.getIdToken = () => _client.getIdToken();
export const isTokenExpired: typeof _client.isTokenExpired = () => _client.isTokenExpired();
export const isSsoProvider: typeof _client.isSsoProvider = () => _client.isSsoProvider();
export const beginSsoLogin: typeof _client.beginSsoLogin = () => _client.beginSsoLogin();
export const completeSsoCallback: typeof _client.completeSsoCallback = () => _client.completeSsoCallback();
