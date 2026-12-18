import { getUserId } from '../../lib/auth-claims.js';
import { APIGatewayProxyEvent, APIGatewayProxyResult } from 'aws-lambda';
import { Logger } from '@aws-lambda-powertools/logger';
import { listPolicies } from '../../lib/dynamo-client.js';
import { corsHeaders } from '../../lib/cors.js';

const logger = new Logger({ serviceName: 'list-policies-handler' });

/**
 * Lambda handler for listing policy documents
 * GET /api/policies
 */
export const handler = async (event: APIGatewayProxyEvent): Promise<APIGatewayProxyResult> => {
  logger.info('List policies request', {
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

    logger.info('Fetching policies');

    // Get policies from DynamoDB
    const policies = await listPolicies();

    logger.info('Policies retrieved', { count: policies.length });

    return {
      statusCode: 200,
      headers: corsHeaders(event.headers?.origin || event.headers?.Origin),
      body: JSON.stringify({ policies }),
    };
  } catch (error) {
    logger.error('Error listing policies', { error });
    return {
      statusCode: 500,
      headers: corsHeaders(event.headers?.origin || event.headers?.Origin),
      body: JSON.stringify({ error: 'Internal server error' }),
    };
  }
};
