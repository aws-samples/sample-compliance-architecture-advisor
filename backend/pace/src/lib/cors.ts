const DEFAULT_LOCAL_ORIGIN = 'http://localhost:5173';
const ALLOWED_ORIGINS = [
  process.env.FRONTEND_URL || '',
  DEFAULT_LOCAL_ORIGIN,
].filter(Boolean);

export function corsHeaders(origin?: string): Record<string, string> {
  const matched =
    origin && ALLOWED_ORIGINS.includes(origin)
      ? origin
      : (ALLOWED_ORIGINS[0] ?? DEFAULT_LOCAL_ORIGIN);
  return {
    'Access-Control-Allow-Origin': matched,
    'Access-Control-Allow-Headers': 'Content-Type,Authorization',
    'Access-Control-Allow-Methods': 'POST,GET,PUT,DELETE,OPTIONS',
    'Access-Control-Allow-Credentials': 'true',
    'Content-Type': 'application/json',
  };
}
