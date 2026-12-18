import {
  getIdToken,
  isTokenExpired,
  buildSigninUrl,
  getApiBaseUrl,
} from './auth';

const API_BASE_URL = getApiBaseUrl();

function redirectToSignin(): never {
  // Out-of-router redirect, so the deploy prefix must be derived from
  // Vite's `base` (import.meta.env.BASE_URL) rather than hardcoded.
  window.location.href = buildSigninUrl(
    import.meta.env.BASE_URL,
    window.location.pathname,
    window.location.search,
  );
  throw new Error('Authentication required');
}

async function request<T>(
  method: 'GET' | 'POST' | 'PUT' | 'PATCH' | 'DELETE',
  path: string,
  body?: unknown,
): Promise<T> {
  const idToken = getIdToken();
  // Proactively redirect if there's no token or it has already expired
  // (#126) — avoids firing a request that is guaranteed to 401, and
  // keeps the returnTo intact so the user lands back here after re-auth.
  if (!idToken || isTokenExpired()) redirectToSignin();

  let response: Response;
  try {
    response = await fetch(`${API_BASE_URL}${path}`, {
      method,
      headers: {
        Authorization: `Bearer ${idToken}`,
        'Content-Type': 'application/json',
      },
      body: body !== undefined ? JSON.stringify(body) : undefined,
    });
  } catch (err) {
    if (err instanceof TypeError && err.message.includes('fetch')) {
      throw new Error(
        'Connection failed. Check your internet connection and try again.',
      );
    }
    throw err;
  }

  if (response.status === 401) redirectToSignin();
  if (!response.ok) {
    let message = `API request failed: ${response.status} ${response.statusText}`;
    try {
      const data = await response.json();
      if (data?.error) message = data.error;
    } catch {
      /* response body not JSON */
    }
    throw new Error(message);
  }

  return (await response.json()) as T;
}

export const apiClient = {
  get<T>(path: string) {
    return request<T>('GET', path);
  },
  post<T>(path: string, body: unknown) {
    return request<T>('POST', path, body);
  },
  patch<T>(path: string, body: unknown) {
    return request<T>('PATCH', path, body);
  },
  put<T>(path: string, body: unknown) {
    return request<T>('PUT', path, body);
  },
  delete<T>(path: string) {
    return request<T>('DELETE', path);
  },
};
