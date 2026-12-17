// Response headers, including the CORS policy, for every PACE Lambda.
//
// FRONTEND_URL is read once, when this module loads. Lambda environment
// variables are fixed for the life of an execution environment, so every
// invocation sees the deployed value. Tests that need a different value
// must set it before importing this module (see the cors*.test.ts files).
//
// - FRONTEND_URL unset or empty: no CORS headers at all. The default
//   deployment serves the PACE UI and API through the same CloudFront
//   distribution, so the browser calls the API same-origin and its
//   same-origin policy applies. infra/stacks/pace_api.py likewise
//   configures no API Gateway CORS policy in this case.
// - FRONTEND_URL set: Access-Control-Allow-Origin is pinned to exactly that
//   origin, with credentials allowed. The request's Origin header is never
//   reflected, and there is no localhost or other fallback origin. Local
//   development that needs cross-origin calls sets FRONTEND_URL explicitly.
const PINNED_ORIGIN = process.env.FRONTEND_URL ?? '';

/**
 * Headers for a PACE API response.
 *
 * @param _origin The request's Origin header. Call sites pass it, but the
 *   result never depends on it: the allowed origin comes only from
 *   FRONTEND_URL, so a request cannot choose which origin is allowed.
 * @returns A new object on every call, so a caller that adds or changes a
 *   header cannot affect another response.
 */
export function corsHeaders(_origin?: string): Record<string, string> {
  if (PINNED_ORIGIN === '') {
    return { 'Content-Type': 'application/json' };
  }
  return {
    'Access-Control-Allow-Origin': PINNED_ORIGIN,
    'Access-Control-Allow-Headers': 'Content-Type,Authorization',
    'Access-Control-Allow-Methods': 'POST,GET,PUT,DELETE,OPTIONS',
    'Access-Control-Allow-Credentials': 'true',
    'Content-Type': 'application/json',
  };
}
