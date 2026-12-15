// @vitest-environment jsdom
//
// The public candidate is Cognito-only: the Architect auth client is always
// built with provider 'cognito'.

import { describe, it, expect, vi, beforeEach } from 'vitest';

const createAuthClient = vi.hoisted(() =>
  vi.fn(() => ({
    signIn: vi.fn(),
    signOut: vi.fn(),
    getIdToken: vi.fn(),
    isTokenExpired: vi.fn(),
    getGroups: vi.fn(),
    getUsername: vi.fn(),
  })),
);

vi.mock('@shared/auth', () => ({
  createAuthClient,
  resolveApiBaseUrl: () => '',
}));

describe('architect-ui auth provider default', () => {
  beforeEach(() => {
    vi.resetModules();
    createAuthClient.mockClear();
  });

  it("defaults to 'cognito' when VITE_AUTH_PROVIDER is unset", async () => {
    vi.stubEnv('VITE_AUTH_PROVIDER', undefined as unknown as string);
    await import('../auth');
    expect(createAuthClient).toHaveBeenCalledTimes(1);
    expect((createAuthClient.mock.calls[0] as unknown[])[0]).toMatchObject({
      provider: 'cognito',
    });
    vi.unstubAllEnvs();
  });

  it("ignores VITE_AUTH_PROVIDER and always uses 'cognito'", async () => {
    vi.stubEnv('VITE_AUTH_PROVIDER', 'something-else');
    await import('../auth');
    expect((createAuthClient.mock.calls[0] as unknown[])[0]).toMatchObject({
      provider: 'cognito',
    });
    vi.unstubAllEnvs();
  });
});
