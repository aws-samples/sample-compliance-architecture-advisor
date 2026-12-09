import { getUserId } from '../../lib/auth-claims.js';
import { APIGatewayProxyEvent, APIGatewayProxyResult } from 'aws-lambda';
import { Logger } from '@aws-lambda-powertools/logger';
import { listEvaluations } from '../../lib/dynamo-client.js';
import { corsHeaders } from '../../lib/cors.js';

const logger = new Logger({ serviceName: 'list-evaluations-handler' });

/**
 * Lambda handler for listing user evaluations
 * GET /api/evaluations
 */
export const handler = async (event: APIGatewayProxyEvent): Promise<APIGatewayProxyResult> => {
  logger.info('List evaluations request', {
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

    logger.info('Fetching evaluations', { requestedBy: userId });

    // Shared compliance workspace (#117): every authenticated user sees
    // every evaluation. userId is passed for the audit log only, not as
    // a filter.
    const evaluations = await listEvaluations(userId);

    logger.info('Evaluations retrieved', {
      requestedBy: userId,
      count: evaluations.length,
    });

    return {
      statusCode: 200,
      headers: corsHeaders(event.headers?.origin || event.headers?.Origin),
      body: JSON.stringify({ evaluations }),
    };
  } catch (error) {
    logger.error('Error listing evaluations', { error });
    return {
      statusCode: 500,
      headers: corsHeaders(event.headers?.origin || event.headers?.Origin),
      body: JSON.stringify({ error: 'Internal server error' }),
    };
  }
};
