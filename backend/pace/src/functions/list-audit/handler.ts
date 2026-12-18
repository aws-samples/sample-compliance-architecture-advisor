import { getUserId, isPaceAdmin, isReviewer } from '../../lib/auth-claims.js';
import { APIGatewayProxyEvent, APIGatewayProxyResult } from 'aws-lambda';
import { Logger } from '@aws-lambda-powertools/logger';
import { listAuditEntries } from '../../lib/dynamo-client.js';
import { corsHeaders } from '../../lib/cors.js';

const logger = new Logger({ serviceName: 'list-audit-handler' });

/** Injectable seam so the handler is testable offline. */
export const deps = { listAuditEntries };

/**
 * Lambda handler for listing audit trail entries
 * GET /api/audit
 *
 * Authorization: the audit list spans every evaluation, so the caller must be
 * a PACE admin (`forge-pace-admin`) or reviewer (`forge-pace-reviewer`),
 * checked server-side against the verified JWT claims. An authenticated
 * caller outside both groups gets 403; a missing JWT subject gets 401.
 */
export const handler = async (event: APIGatewayProxyEvent): Promise<APIGatewayProxyResult> => {
  logger.info('List audit request', {
    path: event.path,
    method: event.httpMethod,
  });

  try {
    // Extract userId from JWT claims
    const userId = getUserId(event);
    if (!userId) {
      logger.warn('Missing user ID from JWT claims');
      return {
        statusCode: 401,
        headers: corsHeaders(event.headers?.origin || event.headers?.Origin),
        body: JSON.stringify({ error: 'Unauthorized - missing user ID' }),
      };
    }

    if (!isPaceAdmin(event) && !isReviewer(event)) {
      logger.warn('Caller is not a PACE admin or reviewer');
      return {
        statusCode: 403,
        headers: corsHeaders(event.headers?.origin || event.headers?.Origin),
        body: JSON.stringify({ error: 'Forbidden - admin or reviewer role required' }),
      };
    }

    logger.info('Fetching audit entries');

    // Get audit entries from DynamoDB (limit 100)
    const entries = await deps.listAuditEntries();

    logger.info('Audit entries retrieved', { count: entries.length });

    return {
      statusCode: 200,
      headers: corsHeaders(event.headers?.origin || event.headers?.Origin),
      body: JSON.stringify({ entries }),
    };
  } catch (error) {
    logger.error('Error listing audit entries', { error });
    return {
      statusCode: 500,
      headers: corsHeaders(event.headers?.origin || event.headers?.Origin),
      body: JSON.stringify({ error: 'Internal server error' }),
    };
  }
};
