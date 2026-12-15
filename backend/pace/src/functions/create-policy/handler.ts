import { getUserId, isPaceAdmin, PACE_ADMIN_GROUP } from '../../lib/auth-claims.js';
import { APIGatewayProxyEvent, APIGatewayProxyResult } from 'aws-lambda';
import { Logger } from '@aws-lambda-powertools/logger';
import { z } from 'zod';
import { corsHeaders } from '../../lib/cors.js';
import { DynamoDBClient } from '@aws-sdk/client-dynamodb';
import { DynamoDBDocumentClient, PutCommand } from '@aws-sdk/lib-dynamodb';
import { randomUUID } from 'crypto';
import { STANDARD_CLIENT_CONFIG } from '../../lib/aws-client-config.js';
import * as idempotency from '../../lib/idempotency.js';
import { isOwnedPolicyKey } from '../../lib/policy-key.js';

const logger = new Logger({ serviceName: 'create-policy-handler' });

const SITE = 'create-policy';

// Injectable seam for tests (!22 convention: no module mocking).
export const deps = {
  docClient: undefined as unknown, // assigned below after client init
  idem: idempotency,
};

// Initialize DynamoDB Document Client. CreatePolicyFn has a 30s Lambda
// timeout, so the standard preset (#96).
const client = new DynamoDBClient({ ...STANDARD_CLIENT_CONFIG });
const docClient = DynamoDBDocumentClient.from(client, {
  marshallOptions: {
    removeUndefinedValues: true,
    convertClassInstanceToMap: true,
  },
});

const TABLE_NAME = process.env.TABLE_NAME || 'PaceTable';
deps.docClient = docClient;

// Validation schema for request body
const requestSchema = z.object({
  name: z.string().min(1, 'Policy name is required'),
  s3Key: z.string().min(1, 'S3 key is required'),
  frameworkType: z.string().min(1, 'Framework type is required'),
  version: z.string().min(1, 'Version is required'),
  tags: z.array(z.string()),
  fileSize: z.number().positive('File size must be positive'),
});

// Response type matching shared/src/types/policy.ts
interface PolicyMetadata {
  id: string;
  name: string;
  s3Key: string;
  frameworkType: string;
  version: string;
  tags: string[];
  uploadedBy: string;
  uploadDate: string;
  updatedAt: string;
  fileSize: number;
}

/**
 * Lambda handler for creating policy document metadata records
 * POST /api/policies
 * Body: { name, s3Key, frameworkType, version, tags[], fileSize }
 * Returns: PolicyMetadata (201 Created)
 */
export const handler = async (event: APIGatewayProxyEvent): Promise<APIGatewayProxyResult> => {
  logger.info('Create policy request', {
    path: event.path,
    method: event.httpMethod,
  });

  // Handle OPTIONS preflight
  if (event.httpMethod === 'OPTIONS') {
    return {
      statusCode: 200,
      headers: corsHeaders(event.headers?.origin || event.headers?.Origin),
      body: '',
    };
  }

  try {
    // Extract userId from Cognito authorizer claims
    const userId = getUserId(event);

    if (!userId) {
      logger.warn('Missing userId in authorizer claims');
      return {
        statusCode: 401,
        headers: corsHeaders(event.headers?.origin || event.headers?.Origin),
        body: JSON.stringify({
          error: 'Unauthorized',
          message: 'User ID not found in authentication token',
        }),
      };
    }

    if (!isPaceAdmin(event)) {
      return {
        statusCode: 403,
        headers: corsHeaders(event.headers?.origin || event.headers?.Origin),
        body: JSON.stringify({
          error: `Forbidden - the ${PACE_ADMIN_GROUP} role is required to create policies`,
        }),
      };
    }

    // Parse and validate request body
    if (!event.body) {
      logger.warn('Missing request body');
      return {
        statusCode: 400,
        headers: corsHeaders(event.headers?.origin || event.headers?.Origin),
        body: JSON.stringify({
          error: 'Bad Request',
          message: 'Request body is required',
        }),
      };
    }

    let body;
    try {
      body = JSON.parse(event.body);
    } catch (parseError) {
      logger.warn('Invalid JSON in request body', { error: parseError });
      return {
        statusCode: 400,
        headers: corsHeaders(event.headers?.origin || event.headers?.Origin),
        body: JSON.stringify({
          error: 'Bad Request',
          message: 'Request body must be valid JSON',
        }),
      };
    }

    const parseResult = requestSchema.safeParse(body);

    if (!parseResult.success) {
      logger.warn('Invalid request body', { errors: parseResult.error.issues });
      return {
        statusCode: 400,
        headers: corsHeaders(event.headers?.origin || event.headers?.Origin),
        body: JSON.stringify({
          error: 'Validation Error',
          details: parseResult.error.issues,
        }),
      };
    }

    const { name, s3Key, frameworkType, version, tags, fileSize } = parseResult.data;

    // The key must be one the presign step issued to THIS caller:
    // policies/user-uploaded/{caller}/{uuid}.(md|txt). Anything else, including
    // another user's prefix or a traversal attempt, is rejected (PCSR F28).
    if (!isOwnedPolicyKey(userId, s3Key)) {
      logger.warn('Rejected s3Key outside the caller upload prefix', { userId });
      return {
        statusCode: 400,
        headers: corsHeaders(event.headers?.origin || event.headers?.Origin),
        body: JSON.stringify({
          error: 'Validation Error',
          message: 's3Key must be a key returned by the presigned URL step for this user',
        }),
      };
    }

    // ---- Idempotency claim (#137, S4 - synchronous site): claim ->
    // PutCommand -> CONFIRM. Timestamp hoisted ABOVE the claim so the stored
    // 201 body is byte-identical on replay (DESIGN D5).
    const explicitKey = deps.idem.getExplicitKey(event);
    if (explicitKey !== null && !deps.idem.validateExplicitKey(explicitKey)) {
      return {
        statusCode: 400,
        headers: corsHeaders(event.headers?.origin || event.headers?.Origin),
        body: JSON.stringify({
          error: 'Validation Error',
          message: 'Idempotency-Key must be 1-128 chars of [A-Za-z0-9_-.]',
        }),
      };
    }

    const canonical = deps.idem.canonicalPayload({
      name,
      s3Key,
      frameworkType,
      version,
      tags: [...(tags ?? [])].sort(),
      fileSize,
    });
    const payloadFp = deps.idem.fingerprint(canonical);
    const key = explicitKey ?? deps.idem.deriveKey(SITE, userId, canonical);
    const keyType = explicitKey !== null ? 'k' : 'h';
    const windowSeconds = explicitKey !== null
      ? deps.idem.EXPLICIT_WINDOW_SECONDS
      : deps.idem.DERIVED_WINDOW_SECONDS;
    const pk = deps.idem.claimPk(SITE, keyType, userId, key);

    // Generate unique policy ID (timestamp hoisted for replay byte-identity)
    const policyId = randomUUID();
    const timestamp = new Date().toISOString();

    // Create policy metadata record
    const policyMetadata: PolicyMetadata = {
      id: policyId,
      name,
      s3Key,
      frameworkType,
      version,
      tags,
      uploadedBy: userId,
      uploadDate: timestamp,
      updatedAt: timestamp,
      fileSize,
    };
    const successBody = JSON.stringify(policyMetadata);

    const claim = await deps.idem.tryClaim(
      SITE, pk, policyId, 201, successBody, payloadFp, windowSeconds
    );
    const claimActive = claim.outcome === 'claimed';
    if (claim.outcome === 'duplicate') {
      const read = await deps.idem.readClaim(pk);
      if (!read.ok || read.item === null) {
        logger.error('idempotency claim could not be read; failing closed');
        return {
          statusCode: 503,
          headers: corsHeaders(event.headers?.origin || event.headers?.Origin),
          body: JSON.stringify({
            error: 'Service temporarily unavailable',
            message: 'Could not verify request idempotency',
          }),
        };
      } else {
        const existing = read.item;
        if (!existing.responseBody) {
          logger.error('idempotency claim unreadable; returning 500');
          return {
            statusCode: 500,
            headers: corsHeaders(event.headers?.origin || event.headers?.Origin),
            body: JSON.stringify({ error: 'Internal Server Error' }),
          };
        }
        if (existing.payloadFingerprint !== payloadFp) {
          return {
            statusCode: 422,
            headers: corsHeaders(event.headers?.origin || event.headers?.Origin),
            body: JSON.stringify({
              error: 'Validation Error',
              message: 'Idempotency-Key reuse with different payload',
            }),
          };
        }
        deps.idem.emitSuppression(SITE, key, existing.resultId ?? '');
        return {
          statusCode: existing.statusCode ?? 201,
          headers: {
            ...corsHeaders(event.headers?.origin || event.headers?.Origin),
            'X-Idempotent-Replay': 'true',
          },
          body: existing.responseBody,
        };
      }
    }
    if (claim.outcome === 'error') {
      logger.error('idempotency claim failed; refusing an unguarded write');
      return {
        statusCode: 503,
        headers: corsHeaders(event.headers?.origin || event.headers?.Origin),
        body: JSON.stringify({
          error: 'Service temporarily unavailable',
          message: 'Could not establish request idempotency',
        }),
      };
    }

    // ---- Issued zone (L5): a PutCommand throw must NOT release (the write
    // may have landed); the claim stays PENDING, bounded by the 90s stale leg.
    // Write to DynamoDB with GSI1 for global policy queries
    // Issued zone (L5/AC11 iv): a throw here must NOT release; PENDING +
    // 90s stale leg bound it.
    await (deps.docClient as typeof docClient).send(
      new PutCommand({
        TableName: TABLE_NAME,
        Item: {
          PK: `POLICY#${policyId}`,
          SK: 'METADATA',
          GSI1PK: 'POLICY',
          GSI1SK: `META#${timestamp}`,
          ...policyMetadata,
        },
      })
    );

    // S4 confirm point: the PutCommand is this site's last state-changing
    // call (synchronous site - no invoke exists).
    if (claimActive) {
      await deps.idem.confirm(pk); // S4 confirm point: put succeeded (AC11 ii)
    }

    logger.info('Policy metadata created', { policyId, userId, name });

    return {
      statusCode: 201,
      headers: corsHeaders(event.headers?.origin || event.headers?.Origin),
      body: successBody,
    };
  } catch (error) {
    logger.error('Error creating policy metadata', { error });

    return {
      statusCode: 500,
      headers: corsHeaders(event.headers?.origin || event.headers?.Origin),
      body: JSON.stringify({ error: 'Internal Server Error' }),
    };
  }
};
