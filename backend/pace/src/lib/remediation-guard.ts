/**
 * Deny-list screen for model-generated remediation snippets (PCSR F30).
 *
 * Remediation code is produced by the model after a human approves the
 * evaluation, and it is then published without a second human review. This
 * module is the compensating control: every snippet is screened with the same
 * rules the ArchitectIQ CloudFormation generator applies
 * (backend/architect/generate_cfn/index.py, `_validate_generated_template`),
 * and a snippet that fails is replaced by a note before anything is persisted
 * or published.
 *
 * Rules (ported from the generator):
 *   1. Wildcard privilege: `*` or `service:*` as a value of Action, NotAction,
 *      Resource, NotResource or Principal.
 *   2. Public ingress: CidrIp / CidrIpv6 of 0.0.0.0/0 or ::/0.
 *   3. Public database: PubliclyAccessible true.
 *   4. Public S3 access: AccessControl PublicRead, PublicReadWrite or
 *      AuthenticatedRead.
 * Additional rules for public buckets (the generator's prompt forbids them):
 *   5. Public access block settings (BlockPublicAcls, BlockPublicPolicy,
 *      IgnorePublicAcls, RestrictPublicBuckets) set to false.
 *   6. Public canned ACLs on the S3 CLI or other tools (public-read,
 *      public-read-write, authenticated-read).
 *
 * Differences from the generator, stated so the behavior is predictable:
 *   - A JSON snippet is parsed and walked like the generator does. Wildcards
 *     inside a statement whose Effect is "Deny" are allowed, because a Deny on
 *     `*` narrows access instead of granting it (common in SCPs). Wildcards in
 *     any other statement are blocked.
 *   - A snippet that is not valid JSON (YAML, CLI, Python, Terraform) is
 *     screened with line-based pattern checks for the same rules. This path
 *     has no Deny exemption, so it errs toward blocking.
 *   - The screen is a deny-list. It does not prove a snippet is safe.
 */

export interface RemediationScreenResult {
  allowed: boolean;
  /** Short rule descriptions. Never contains the snippet text. */
  violations: string[];
}

interface RemediationLike {
  type: string;
  summary: string;
  code: string;
}

export const AI_GENERATED_LABEL = 'AI-generated, not reviewed';

const WILDCARD_KEYS = new Set([
  'Action',
  'NotAction',
  'Resource',
  'NotResource',
  'Principal',
]);
const PUBLIC_ACLS = new Set(['PublicRead', 'PublicReadWrite', 'AuthenticatedRead']);
const PUBLIC_ACCESS_BLOCK_KEYS = new Set([
  'BlockPublicAcls',
  'BlockPublicPolicy',
  'IgnorePublicAcls',
  'RestrictPublicBuckets',
]);

function isWildcard(value: unknown): boolean {
  return value === '*' || (typeof value === 'string' && value.endsWith(':*'));
}

function wildcardIn(value: unknown): boolean {
  // Principal may be { AWS: '*' } or { AWS: ['*'] }.
  if (Array.isArray(value)) return value.some(wildcardIn);
  if (value !== null && typeof value === 'object') {
    return Object.values(value as Record<string, unknown>).some(wildcardIn);
  }
  return isWildcard(value);
}

function isFalse(value: unknown): boolean {
  return value === false || (typeof value === 'string' && value.toLowerCase() === 'false');
}

function isTrue(value: unknown): boolean {
  return value === true || (typeof value === 'string' && value.toLowerCase() === 'true');
}

function walkJson(value: unknown, path: string, out: Set<string>): void {
  if (Array.isArray(value)) {
    value.forEach((child, i) => walkJson(child, `${path}[${i}]`, out));
    return;
  }
  if (value === null || typeof value !== 'object') return;
  const obj = value as Record<string, unknown>;
  const denyStatement = obj.Effect === 'Deny';
  for (const [key, child] of Object.entries(obj)) {
    const childPath = path ? `${path}.${key}` : key;
    if (WILDCARD_KEYS.has(key) && !denyStatement && wildcardIn(child)) {
      out.add(`wildcard privilege at ${childPath}`);
    }
    if ((key === 'CidrIp' || key === 'CidrIpv6') && (child === '0.0.0.0/0' || child === '::/0')) {
      out.add(`public ingress at ${childPath}`);
    }
    if (key === 'PubliclyAccessible' && isTrue(child)) {
      out.add(`public database at ${childPath}`);
    }
    if (key === 'AccessControl' && typeof child === 'string' && PUBLIC_ACLS.has(child)) {
      out.add(`public S3 access at ${childPath}`);
    }
    if (PUBLIC_ACCESS_BLOCK_KEYS.has(key) && isFalse(child)) {
      out.add(`public access block disabled at ${childPath}`);
    }
    walkJson(child, childPath, out);
  }
}

const STRING_RE = /["']([^"'\n]*)["']/g;

/** Collect the values that belong to a wildcard-sensitive key in free text. */
function textWildcard(lines: string[]): boolean {
  for (let i = 0; i < lines.length; i++) {
    const m = /\b(Action|NotAction|Resource|NotResource|Principal)\b["']?\s*[:=]\s*(.*)$/.exec(
      lines[i]
    );
    if (!m) continue;
    let rest = m[2];
    // YAML block list: key with no inline value, items on following lines.
    if (rest.trim() === '') {
      for (let j = i + 1; j < lines.length; j++) {
        const item = /^\s*-\s*(.*)$/.exec(lines[j]);
        if (!item) break;
        rest += ` ${item[1]}`;
      }
    }
    // Multi-line bracket list.
    if (rest.includes('[') && !rest.includes(']')) {
      for (let j = i + 1; j < lines.length && !rest.includes(']'); j++) {
        rest += ` ${lines[j]}`;
      }
    }
    const candidates: string[] = [];
    for (const s of rest.matchAll(STRING_RE)) candidates.push(s[1].trim());
    const bare = rest
      .replace(STRING_RE, ' ')
      .split(/[\s,[\]{}]+/)
      .map((t) => t.trim())
      .filter(Boolean);
    candidates.push(...bare);
    if (candidates.some(isWildcard)) return true;
  }
  return false;
}

function screenText(code: string, out: Set<string>): void {
  const lines = code.split(/\r?\n/);
  if (textWildcard(lines)) out.add('wildcard privilege');

  for (const line of lines) {
    const removes = /\b(revoke|delete|remove|deny)\b/i.test(line);
    if (
      !removes &&
      /(CidrIp|CidrIpv6|cidr_blocks|cidr_ipv4|cidr_ipv6|--cidr)\b/i.test(line) &&
      /(0\.0\.0\.0\/0|::\/0)/.test(line)
    ) {
      out.add('public ingress');
    }
    if (
      /(PubliclyAccessible|publicly_accessible)["']?\s*[:=]\s*["']?true\b/i.test(line) ||
      /(^|\s)--publicly-accessible\b/.test(line)
    ) {
      out.add('public database');
    }
    if (/AccessControl["']?\s*[:=]\s*["']?(PublicRead|PublicReadWrite|AuthenticatedRead)\b/.test(line)) {
      out.add('public S3 access');
    }
    if (/(--acl\b|\bacl\b["']?\s*[:=])\s*["']?(public-read|public-read-write|authenticated-read)\b/i.test(line)) {
      out.add('public S3 access');
    }
    if (
      /(BlockPublicAcls|BlockPublicPolicy|IgnorePublicAcls|RestrictPublicBuckets|block_public_acls|block_public_policy|ignore_public_acls|restrict_public_buckets)["']?\s*[:=]\s*["']?false\b/i.test(
        line
      )
    ) {
      out.add('public access block disabled');
    }
  }
}

/** Screen one remediation snippet against the deny-list. */
export function screenRemediationCode(code: string): RemediationScreenResult {
  const violations = new Set<string>();
  let parsed: unknown;
  let isJson = false;
  try {
    parsed = JSON.parse(code);
    isJson = parsed !== null && typeof parsed === 'object';
  } catch {
    isJson = false;
  }
  if (isJson) {
    walkJson(parsed, '', violations);
  } else {
    screenText(code, violations);
  }
  return { allowed: violations.size === 0, violations: [...violations] };
}

export function blockedNote(violations: readonly string[]): string {
  return [
    '# Remediation snippet withheld by FORGE.',
    '# The generated code matched a safety deny-list rule and was not published:',
    ...violations.map((v) => `#  - ${v}`),
    '# Write the fix manually and have it reviewed before use.',
  ].join('\n');
}

/**
 * Return a remediation safe to persist and publish. A snippet that fails the
 * screen keeps its type and summary, and its code is replaced by a note.
 */
export function screenRemediation<T extends RemediationLike>(remediation: T): T {
  const result = screenRemediationCode(remediation.code);
  if (result.allowed) return remediation;
  return { ...remediation, code: blockedNote(result.violations) };
}
