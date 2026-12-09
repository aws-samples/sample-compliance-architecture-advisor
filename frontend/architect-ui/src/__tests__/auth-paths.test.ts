// @vitest-environment jsdom
//
// #107 (extended to architect-ui) — the deploy prefix ('/architect/') must be
// DERIVED from Vite's import.meta.env.BASE_URL, never hardcoded. These are the
// same two roles that were fixed in pace-ui: the api-client 401 redirect and
// the auth callbackPath.
//
// The helpers themselves are pure, but src/auth.ts runs a localStorage purge at
// import time (#32), so this suite needs jsdom rather than the NODE default.

import { describe, it, expect } from 'vitest';

import { baseRoot, joinBasePath, buildExpiredUrl } from '../auth';

describe('baseRoot', () => {
  it('leaves an already-normalized base untouched', () => {
    expect(baseRoot('/architect/')).toBe('/architect/');
  });

  it('adds the trailing slash when the base lacks one', () => {
    expect(baseRoot('/architect')).toBe('/architect/');
  });

  it('collapses a repeated trailing slash', () => {
    expect(baseRoot('/architect//')).toBe('/architect/');
  });

  it('maps the root base to a bare slash rather than an empty string', () => {
    expect(baseRoot('/')).toBe('/');
  });

  it('treats an empty base as the root', () => {
    expect(baseRoot('')).toBe('/');
  });
});

describe('joinBasePath', () => {
  it('joins the standard Architect base with an app-relative path', () => {
    expect(joinBasePath('/architect/', 'auth/callback')).toBe(
      '/architect/auth/callback',
    );
  });

  it('is insensitive to a missing trailing slash on the base', () => {
    expect(joinBasePath('/architect', 'auth/callback')).toBe(
      '/architect/auth/callback',
    );
  });

  it('is insensitive to a leading slash on the path', () => {
    expect(joinBasePath('/architect/', '/auth/callback')).toBe(
      '/architect/auth/callback',
    );
  });

  it('produces a root-relative path when mounted at the root', () => {
    expect(joinBasePath('/', 'auth/callback')).toBe('/auth/callback');
  });

  it('tracks a different deploy prefix — the whole point of #107', () => {
    expect(joinBasePath('/iq/', 'auth/callback')).toBe('/iq/auth/callback');
  });
});

describe('buildExpiredUrl', () => {
  it('reproduces the previously-hardcoded URL when the base is /architect/', () => {
    expect(buildExpiredUrl('/architect/')).toBe('/architect/?expired=1');
  });

  it('keeps the trailing slash before the query, so it hits the SPA index', () => {
    // '/architect?expired=1' would miss the S3 index object; the slash matters.
    expect(buildExpiredUrl('/architect')).toBe('/architect/?expired=1');
  });

  it('does not hardcode /architect/ — a re-mounted app follows its base', () => {
    const url = buildExpiredUrl('/iq/');
    expect(url).toBe('/iq/?expired=1');
    expect(url).not.toContain('/architect/');
  });

  it('emits a single slash when mounted at the root', () => {
    expect(buildExpiredUrl('/')).toBe('/?expired=1');
    expect(buildExpiredUrl('')).toBe('/?expired=1');
  });
});
