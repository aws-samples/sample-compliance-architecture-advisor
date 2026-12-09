/**
 * Idempotency claim helper for PACE dispatchers (#137): start-evaluation (S1)
 * and create-policy (S4).
 *
 * Implements the frozen DESIGN-137-IDEMPOTENCY contract: derived/explicit
 * keys, claim rows in the shared table, stored-response replay, staleness
 * re-claim, and the duplicate-suppression log event. Counterpart of
 * backend/architect/submit_workload/idempotency.py — keep both in sync with
 * the design doc.
 */
import { createHash } from 'crypto';
import { APIGatewayProxyEvent } from 'aws-lambda';
import { DynamoDBClient } from '@aws-sdk/client-dynamodb';
import { DynamoDBDocumentClient, PutCommand, GetCommand, UpdateCommand } from '@aws-sdk/lib-dynamodb';
import { Logger } from '@aws-lambda-powertools/logger';
import { STANDARD_CLIENT_CONFIG } from './aws-client-config.js';

const logger = new Logger({ serviceName: 'idempotency' });

// Runs inside the dispatcher Lambdas (30s timeout), so the standard
// transport preset (#96) — apply it here too so the client-config guard
// stays green and a hung claim call can't consume the budget.
const client = new DynamoDBClient({ ...STANDARD_CLIENT_CONFIG });
const docClient = DynamoDBDocumentClient.from(client, {
  marshallOptions: { removeUndefinedValues: true },
});

const TABLE_NAME = process.env.TABLE_NAME || 'PaceTable';

// Locked structure, tunable values (DESIGN §3).
export const DERIVED_WINDOW_SECONDS = 900;
export const EXPLICIT_WINDOW_SECONDS = 86400;
export const STALE_SECONDS = 90; // 3x the 30s dispatcher timeout (pace_compute.py:13,16)
const FINGERPRINT_HEX_CHARS = 12;

const KEY_RE = /^[A-Za-z0-9_\-.]{1,128}$/;
const SANITIZE_RE = /[^A-Za-z0-9_\-.]/g;

export interface ClaimResult {
  outcome: 'claimed' | 'duplicate' | 'error';
}

export interface ClaimRecord {
  resultId?: string;
  statusCode?: number;
  responseBody?: string;
  payloadFingerprint?: string;
  state?: string;
}

/** Read the Idempotency-Key header (both casings; empty = absent, D1). */
export function getExplicitKey(event: APIGatewayProxyEvent): string | null {
  const key = event.headers?.['idempotency-key'] || event.headers?.['Idempotency-Key'] || '';
  return key || null;
}

/** True when a client-supplied Idempotency-Key is well-formed (D2). */
export function validateExplicitKey(key: string): boolean {
  return KEY_RE.test(key);
}

/** The D4 canonical payload: caller passes the pinned field object. */
export function canonicalPayload(fields: Record<string, unknown>): string {
  const sorted: Record<string, unknown> = {};
  for (const k of Object.keys(fields).sort()) sorted[k] = fields[k];
  return JSON.stringify(sorted);
}

/** sha256 hex of the canonical payload (L9 gate input, pinned). */
export function fingerprint(canonical: string): string {
  return createHash('sha256').update(canonical, 'utf8').digest('hex');
}

/** The L1 derived key: sha256 over newline-joined site/user/payload, hex. */
export function deriveKey(site: string, userId: string, canonical: string): string {
  return createHash('sha256').update([site, userId, canonical].join('\n'), 'utf8').digest('hex');
}

/** D3: IDEMP#<site>#<kt>#<userId>#<key>. kt: h=derived, k=explicit. */
export function claimPk(site: string, keyType: 'h' | 'k', userId: string, key: string): string {
  return `IDEMP#${site}#${keyType}#${userId}#${key}`;
}

/** Charset-clamp any id before logging (D15 log-injection guard). */
function sanitizeForLog(value: string): string {
  return String(value).replace(SANITIZE_RE, '_').slice(0, 64);
}

/** Build the D15 suppression record (pure - unit-testable shape). */
export function suppressionRecord(site: string, key: string | null, replayedId: string): {
  event: string; site: string; keyFingerprint: string | null; replayedId: string;
} {
  return {
    event: 'idempotency.duplicate_suppressed',
    site,
    keyFingerprint: key === null
      ? null
      : createHash('sha256').update(key, 'utf8').digest('hex').slice(0, FINGERPRINT_HEX_CHARS),
    replayedId: sanitizeForLog(replayedId),
  };
}

/** The L7/D15 duplicate-suppression event: one structured line. */
export function emitSuppression(site: string, key: string, replayedId: string): void {
  logger.info('idempotency.duplicate_suppressed', suppressionRecord(site, key, replayedId));
}

/** Minimal send-shaped client so tests can inject a hand stub (!22 style: no module mocking). */
export interface SendClient {
  send(command: unknown): Promise<unknown>;
}

/**
 * Attempt the conditional claim (D7).
 * 'error' = claim infrastructure failed -> caller FAILS OPEN (D16).
 */
export async function tryClaim(
  site: string,
  pk: string,
  resultId: string,
  statusCode: number,
  responseBody: string,
  payloadFingerprint: string,
  windowSeconds: number,
  nowSeconds?: number,
  client: SendClient = docClient
): Promise<ClaimResult> {
  const now = Math.floor(nowSeconds ?? Date.now() / 1000);
  try {
    await client.send(
      new PutCommand({
        TableName: TABLE_NAME,
        Item: {
          PK: pk,
          SK: 'CLAIM',
          site,
          createdAt: now,
          expiresAt: now + windowSeconds,
          state: 'PENDING',
          resultId,
          statusCode,
          responseBody,
          payloadFingerprint,
        },
        ConditionExpression:
          'attribute_not_exists(PK) OR expiresAt < :now OR (#st = :pending AND createdAt < :stale)',
        ExpressionAttributeNames: { '#st': 'state' },
        ExpressionAttributeValues: {
          ':now': now,
          ':pending': 'PENDING',
          ':stale': now - STALE_SECONDS,
        },
      })
    );
    return { outcome: 'claimed' };
  } catch (err) {
    if ((err as { name?: string })?.name === 'ConditionalCheckFailedException') {
      return { outcome: 'duplicate' };
    }
    logger.warn('idempotency claim failed open', { error: err });
    return { outcome: 'error' };
  }
}

/** Strongly-consistent read of an existing claim (D11).
 * ok=false means the READ ITSELF failed (D16: caller fails open);
 * ok=true + item=null means the row is genuinely absent (D11: proceed fresh). */
export async function readClaim(
  pk: string,
  client: SendClient = docClient
): Promise<{ ok: boolean; item: ClaimRecord | null }> {
  try {
    const resp = await client.send(
      new GetCommand({ TableName: TABLE_NAME, Key: { PK: pk, SK: 'CLAIM' }, ConsistentRead: true })
    );
    return { ok: true, item: ((resp as { Item?: ClaimRecord }).Item) ?? null };
  } catch (err) {
    logger.warn('idempotency claim read failed open', { error: err });
    return { ok: false, item: null };
  }
}

/** Mark the claim CONFIRMED after the site's last state-changing call (D5). */
export async function confirm(pk: string, client: SendClient = docClient): Promise<void> {
  try {
    await client.send(
      new UpdateCommand({
        TableName: TABLE_NAME,
        Key: { PK: pk, SK: 'CLAIM' },
        UpdateExpression: 'SET #st = :confirmed',
        ExpressionAttributeNames: { '#st': 'state' },
        ExpressionAttributeValues: { ':confirmed': 'CONFIRMED' },
      })
    );
  } catch (err) {
    // Confirm failure leaves PENDING; the stale leg bounds it.
    logger.warn('idempotency confirm failed', { error: err });
  }
}

/**
 * L5 release: expiresAt=0 via UpdateItem (never delete). Warn on failure,
 * never mask the caller's original exception.
 */
export async function release(pk: string, client: SendClient = docClient): Promise<void> {
  try {
    await client.send(
      new UpdateCommand({
        TableName: TABLE_NAME,
        Key: { PK: pk, SK: 'CLAIM' },
        UpdateExpression: 'SET expiresAt = :zero',
        ExpressionAttributeValues: { ':zero': 0 },
      })
    );
  } catch (err) {
    logger.warn('idempotency release failed', { error: err });
  }
}
