// #107 — the deploy prefix ('/evaluate/') must be DERIVED from Vite's
// import.meta.env.BASE_URL, never hardcoded. These helpers are pure, so this
// suite runs in vitest's default NODE environment (no jsdom needed).

import { describe, it, expect } from 'vitest';

import { joinBasePath, buildSigninUrl } from '../auth';

describe('joinBasePath', () => {
  it('joins the standard PACE base with an app-relative path', () => {
    expect(joinBasePath('/evaluate/', 'auth/signin')).toBe(
      '/evaluate/auth/signin',
    );
  });

  it('is insensitive to a missing trailing slash on the base', () => {
    expect(joinBasePath('/evaluate', 'auth/signin')).toBe(
      '/evaluate/auth/signin',
    );
  });

  it('is insensitive to a leading slash on the path', () => {
    expect(joinBasePath('/evaluate/', '/auth/signin')).toBe(
      '/evaluate/auth/signin',
    );
  });

  it('produces a root-relative path when mounted at the root', () => {
    expect(joinBasePath('/', 'auth/callback')).toBe('/auth/callback');
  });

  it('treats an empty base as the root rather than emitting a relative path', () => {
    expect(joinBasePath('', 'auth/callback')).toBe('/auth/callback');
  });

  it('tracks a different deploy prefix — the whole point of #107', () => {
    expect(joinBasePath('/pace/', 'auth/callback')).toBe('/pace/auth/callback');
  });
});

describe('buildSigninUrl', () => {
  it('derives the prefix and preserves the return location', () => {
    expect(buildSigninUrl('/evaluate/', '/dashboard', '')).toBe(
      '/evaluate/auth/signin?returnTo=%2Fdashboard',
    );
  });

  it('url-encodes the query string of the return location', () => {
    expect(buildSigninUrl('/evaluate/', '/results', '?id=abc&tab=gaps')).toBe(
      '/evaluate/auth/signin?returnTo=%2Fresults%3Fid%3Dabc%26tab%3Dgaps',
    );
  });

  it('does not hardcode /evaluate/ — a re-mounted app follows its base', () => {
    const url = buildSigninUrl('/pace/', '/dashboard', '');
    expect(url).toBe('/pace/auth/signin?returnTo=%2Fdashboard');
    expect(url).not.toContain('/evaluate/');
  });
});
