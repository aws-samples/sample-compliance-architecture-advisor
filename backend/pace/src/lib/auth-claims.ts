// Cognito JWT claim-extraction helper. PACE Lambdas were originally written
// for an API Gateway REST authorizer, where claims live at
// `event.requestContext.authorizer.claims`. FORGE puts PACE behind an HTTP
// API (v2) JWT authorizer, which nests them at
// `event.requestContext.authorizer.jwt.claims`. This helper accepts both.
type ClaimsCarrier = {
  requestContext?: {
    // `authorizer` is nullable on the real `APIGatewayProxyEvent` type, so we
    // tolerate `null` here (and unknown extra fields) to accept an event value
    // directly without a cast. We only read `.claims` / `.jwt.claims`.
    authorizer?:
      | ({
          claims?: Record<string, unknown> | null;
          jwt?: { claims?: Record<string, unknown> | null } | null;
        } & Record<string, unknown>)
      | null;
  };
};

export function getClaims(event: ClaimsCarrier): Record<string, unknown> {
  const auth = event.requestContext?.authorizer;
  return auth?.jwt?.claims ?? auth?.claims ?? {};
}

export function getUserId(event: ClaimsCarrier): string | undefined {
  const claims = getClaims(event);
  const sub = claims.sub;
  return typeof sub === 'string' ? sub : undefined;
}

/**
 * The Cognito group that grants the reviewer/approver role
 * (pace-review-and-adjudication task 11, Req 10.1). This is the
 * HIGHER-privilege role that may adjudicate and approve an evaluation —
 * distinct from `forge-pace-admin`, which only permits running one. Kept as
 * a single exported constant so the group name has ONE definition shared by
 * every adjudication/approval handler; it mirrors the Cognito group created
 * in `infra/stacks/shared.py` (`forge-pace-reviewer`).
 */
export const REVIEWER_GROUP = 'forge-pace-reviewer';
export const PACE_ADMIN_GROUP = 'forge-pace-admin';

/**
 * Read the caller's Cognito groups from the VERIFIED authorizer claims.
 *
 * SECURITY: this reads ONLY `event.requestContext.authorizer(.jwt).claims` —
 * the claims the API Gateway JWT authorizer already verified. It NEVER
 * decodes a raw token or trusts a client-supplied field. Authorization
 * decisions in the handlers are made against this, never against an
 * unverified decode (see the `_unverified_groups_from_token` banner in
 * `auth_login`).
 *
 * Cognito can serialize `cognito:groups` two ways depending on the authorizer
 * path, and this tolerates both — mirroring the Python `_caller` parser in
 * the ArchitectIQ handlers:
 *   - a JSON array, e.g. `["forge-pace-reviewer","forge-pace-admin"]`
 *     (HTTP API v2 JWT authorizer);
 *   - a bracketed, space-separated string, e.g.
 *     `"[forge-pace-reviewer forge-pace-admin]"` (REST/other paths).
 * Anything else (absent claim, wrong type) yields `[]`.
 */
export function getGroups(event: ClaimsCarrier): string[] {
  const raw = getClaims(event)['cognito:groups'];
  if (Array.isArray(raw)) {
    return raw.filter((g): g is string => typeof g === 'string' && g.length > 0);
  }
  if (typeof raw === 'string') {
    // Strip the surrounding brackets Cognito adds, then split on whitespace
    // and/or commas so both `[a b]` and `a,b` forms are handled.
    return raw
      .replace(/^\[|\]$/g, '')
      .split(/[\s,]+/)
      .filter((g) => g.length > 0);
  }
  return [];
}

/** Is the caller a member of the given Cognito group (verified claims)? */
export function hasGroup(event: ClaimsCarrier, group: string): boolean {
  return getGroups(event).includes(group);
}

/**
 * Is the caller a PACE reviewer/approver (member of `REVIEWER_GROUP`)?
 * The single server-side gate the adjudication/approval handlers use to
 * grant the reviewer role (403 when false, for an authenticated non-member).
 */
export function isReviewer(event: ClaimsCarrier): boolean {
  return hasGroup(event, REVIEWER_GROUP);
}

/** Is the caller allowed to run and manage PACE evaluations? */
export function isPaceAdmin(event: ClaimsCarrier): boolean {
  return hasGroup(event, PACE_ADMIN_GROUP);
}
