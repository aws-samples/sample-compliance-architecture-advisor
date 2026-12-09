import { getUserId } from '../../lib/auth-claims.js';
import { APIGatewayProxyEvent, APIGatewayProxyResult } from 'aws-lambda';
import { Logger } from '@aws-lambda-powertools/logger';
import { listAuditEntries } from '../../lib/dynamo-client.js';
import { corsHeaders } from '../../lib/cors.js';

const logger = new Logger({ serviceName: 'list-audit-handler' });

/**
 * Lambda handler for listing audit trail entries
 * GET /api/audit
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

    logger.info('Fetching audit entries');

    // Get audit entries from DynamoDB (limit 100)
    const entries = await listAuditEntries();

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
