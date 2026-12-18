import {
  getUserId,
  isPaceAdmin,
  PACE_ADMIN_GROUP,
} from '../../lib/auth-claims.js';
import { APIGatewayProxyEvent, APIGatewayProxyResult } from 'aws-lambda';
import { Logger } from '@aws-lambda-powertools/logger';
import { LambdaClient, InvokeCommand } from '@aws-sdk/client-lambda';
import crypto from 'crypto';
import { AnalysisRequestSchema } from '../../lib/analysis-schema.js';
import {
  createEvaluation,
  listPolicies,
} from '../../lib/dynamo-client.js';
import { corsHeaders } from '../../lib/cors.js';
import { STANDARD_CLIENT_CONFIG } from '../../lib/aws-client-config.js';
import * as idempotency from '../../lib/idempotency.js';

const logger = new Logger({ serviceName: 'start-evaluation-handler' });

const SITE = 'start-evaluation';

// StartEvalFn has a 30s Lambda timeout, so the standard preset (#96).
// The downstream invoke is InvocationType 'Event', so this call only
// waits for Lambda to accept the payload, not for processing.
const lambdaClient = new LambdaClient({
  region: process.env.AWS_REGION,
  ...STANDARD_CLIENT_CONFIG,
});

const PROCESS_EVALUATION_FUNCTION = process.env.PROCESS_EVALUATION_FUNCTION;
if (!PROCESS_EVALUATION_FUNCTION) {
  throw new Error('PROCESS_EVALUATION_FUNCTION environment variable is not set');
}
// Injectable seam for tests (!22 convention: no module mocking; tests
// overwrite properties of this object). Production uses the real bindings.
export const deps = {
  lambdaClient,
  listPolicies,
  createEvaluation,
  idem: idempotency,
};


/**
 * Lambda handler for starting an evaluation
 * POST /api/evaluations
 * Body: { serviceName: string }
 *
 * Creates the evaluation record and asynchronously invokes the processing Lambda.
 */
export const handler = async (event: APIGatewayProxyEvent): Promise<APIGatewayProxyResult> => {
  logger.info('Start evaluation request', {
    path: event.path,
    method: event.httpMethod,
  });

  try {
    const userId = getUserId(event);
    if (!userId) {
      logger.warn('Missing user ID from JWT claims');
      return {
        statusCode: 401,
        headers: corsHeaders(event.headers?.origin || event.headers?.Origin),
        body: JSON.stringify({ error: 'Unauthorized - missing user ID' }),
      };
    }
    if (!isPaceAdmin(event)) {
      return {
        statusCode: 403,
        headers: corsHeaders(event.headers?.origin || event.headers?.Origin),
        body: JSON.stringify({
          error: `Forbidden - the ${PACE_ADMIN_GROUP} role is required to run an evaluation`,
        }),
      };
    }

    let body;
    try {
      body = JSON.parse(event.body || '{}');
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

    const parseResult = AnalysisRequestSchema.safeParse(body);

    if (!parseResult.success) {
      logger.warn('Invalid request body', { errors: parseResult.error.issues });
      return {
        statusCode: 400,
        headers: corsHeaders(event.headers?.origin || event.headers?.Origin),
        body: JSON.stringify({
          error: 'Invalid request',
          details: parseResult.error.issues,
        }),
      };
    }

    const { serviceName } = parseResult.data;

    const policies = await deps.listPolicies();

    if (policies.length === 0) {
      logger.warn('No policy documents found');
      return {
        statusCode: 400,
        headers: corsHeaders(event.headers?.origin || event.headers?.Origin),
        body: JSON.stringify({
          error: 'No policy documents found. Upload at least one policy document before starting an evaluation.',
        }),
      };
    }

    const policyIds = policies.map((p) => p.id);

    // ---- Idempotency claim (#137): after every non-throwing error return,
    // before any state-changing call (DESIGN D5). policyIds are part of the
    // derived key (D4) so a policy-corpus change correctly re-runs.
    const explicitKey = deps.idem.getExplicitKey(event);
    if (explicitKey !== null && !deps.idem.validateExplicitKey(explicitKey)) {
      return {
        statusCode: 400,
        headers: corsHeaders(event.headers?.origin || event.headers?.Origin),
        body: JSON.stringify({
          error: 'Invalid request',
          message: 'Idempotency-Key must be 1-128 chars of [A-Za-z0-9_-.]',
        }),
      };
    }

    const canonical = deps.idem.canonicalPayload({
      serviceName,
      policyIds: [...policyIds].sort(),
    });
    const payloadFp = deps.idem.fingerprint(canonical);
    const key = explicitKey ?? deps.idem.deriveKey(SITE, userId, canonical);
    const keyType = explicitKey !== null ? 'k' : 'h';
    const windowSeconds = explicitKey !== null
      ? deps.idem.EXPLICIT_WINDOW_SECONDS
      : deps.idem.DERIVED_WINDOW_SECONDS;
    const pk = deps.idem.claimPk(SITE, keyType, userId, key);

    const evaluationId = crypto.randomUUID();
    const pendingBody = JSON.stringify({ evaluationId, status: 'pending' });

    const claim = await deps.idem.tryClaim(
      SITE, pk, evaluationId, 202, pendingBody, payloadFp, windowSeconds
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
            body: JSON.stringify({ error: 'Internal server error' }),
          };
        }
        if (existing.payloadFingerprint !== payloadFp) {
          // L9: explicit-key reuse with a different payload.
          return {
            statusCode: 422,
            headers: corsHeaders(event.headers?.origin || event.headers?.Origin),
            body: JSON.stringify({
              error: 'Invalid request',
              message: 'Idempotency-Key reuse with different payload',
            }),
          };
        }
        deps.idem.emitSuppression(SITE, key, existing.resultId ?? '');
        return {
          statusCode: existing.statusCode ?? 202,
          headers: {
            ...corsHeaders(event.headers?.origin || event.headers?.Origin),
            'X-Idempotent-Replay': 'true',
          },
          body: existing.responseBody,
        };
      }
    }
    if (claim.outcome === 'error') {
      logger.error('idempotency claim failed; refusing an unguarded dispatch');
      return {
        statusCode: 503,
        headers: corsHeaders(event.headers?.origin || event.headers?.Origin),
        body: JSON.stringify({
          error: 'Service temporarily unavailable',
          message: 'Could not establish request idempotency',
        }),
      };
    }

    // ---- Pre-dispatch zone (L5): a throw here releases the claim (no
    // state-changing call attempted yet). Assembly only.
    let issuedZone = false;
    try {
      logger.info('Starting evaluation', { evaluationId, serviceName, userId });

      // ---- Issued zone (L5): from the first attempted state-changing call
      // on, a throw must NOT release the claim (the call may have taken
      // effect). The 90s stale leg bounds recovery.
      issuedZone = true;
      await deps.createEvaluation(evaluationId, userId, serviceName, policyIds);

      // Invoke processing Lambda asynchronously (Event returns immediately)
      await deps.lambdaClient.send(
        new InvokeCommand({
          FunctionName: PROCESS_EVALUATION_FUNCTION,
          InvocationType: 'Event',
          Payload: Buffer.from(
            JSON.stringify({
              evaluationId,
              userId,
              serviceName,
              policyIds,
            })
          ),
        })
      );
    } catch (dispatchError) {
      if (claimActive && !issuedZone) {
        await deps.idem.release(pk); // AC11(iii)
      }
      throw dispatchError; // issued-zone throws propagate, claim stays PENDING
    }

    if (claimActive) {
      await deps.idem.confirm(pk);
    }

    logger.info('Processing Lambda invoked asynchronously', { evaluationId });

    return {
      statusCode: 202,
      headers: corsHeaders(event.headers?.origin || event.headers?.Origin),
      body: pendingBody,
    };
  } catch (error) {
    logger.error('Error starting evaluation', { error });
    return {
      statusCode: 500,
      headers: corsHeaders(event.headers?.origin || event.headers?.Origin),
      body: JSON.stringify({ error: 'Internal server error' }),
    };
  }
};
