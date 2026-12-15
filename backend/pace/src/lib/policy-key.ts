/**
 * Object-key format for user-uploaded policy documents (PCSR F28).
 *
 * The presign step (s3-presigner.ts) builds keys with this module, and
 * create-policy accepts only keys that match it for the authenticated caller.
 * Keeping both on one definition prevents the two from drifting apart.
 *
 * Format: policies/user-uploaded/{callerSegment}/{uuid}.(md|txt)
 */

export const POLICY_KEY_PREFIX = 'policies/user-uploaded/';

/** The JWT subject clamped to a single safe path segment. */
export function policyUserSegment(userId: string): string {
  return userId.replace(/[^A-Za-z0-9_-]/g, '_').slice(0, 128);
}

const UUID_FILE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}\.(md|txt)$/i;

export function buildPolicyKey(userId: string, uuid: string, extension: 'md' | 'txt'): string {
  return `${POLICY_KEY_PREFIX}${policyUserSegment(userId)}/${uuid}.${extension}`;
}

/** True only for a key under the caller's own prefix with a uuid file name. */
export function isOwnedPolicyKey(userId: string, s3Key: string): boolean {
  const prefix = `${POLICY_KEY_PREFIX}${policyUserSegment(userId)}/`;
  if (!s3Key.startsWith(prefix)) return false;
  // The remainder must be exactly one uuid file name: no slashes, dot
  // segments, encoded separators or traversal sequences can pass this.
  return UUID_FILE.test(s3Key.slice(prefix.length));
}
