import { getUserId } from '../../lib/auth-claims.js';
import { APIGatewayProxyEvent, APIGatewayProxyResult } from 'aws-lambda';
import { Logger } from '@aws-lambda-powertools/logger';
import { getEvaluationStatus } from '../../lib/dynamo-client.js';
import { corsHeaders } from '../../lib/cors.js';

const logger = new Logger({ serviceName: 'get-evaluation-status-handler' });

/**
 * Lambda handler for getting evaluation status
 * GET /api/evaluations/{id}/status
 */
export const handler = async (event: APIGatewayProxyEvent): Promise<APIGatewayProxyResult> => {
  logger.info('Get evaluation status request', {
    path: event.path,
    method: event.httpMethod,
    pathParameters: event.pathParameters,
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

    // Extract evaluation ID from path parameters. The HTTP API route
    // uses {evaluationId}; older REST routes used {id}. Accept both.
    const evaluationId =
      event.pathParameters?.evaluationId ?? event.pathParameters?.id;
    if (!evaluationId) {
      logger.warn('Missing evaluation ID in path parameters');
      return {
        statusCode: 400,
        headers: corsHeaders(event.headers?.origin || event.headers?.Origin),
        body: JSON.stringify({ error: 'Evaluation ID is required' }),
      };
    }

    logger.info('Fetching evaluation status', { evaluationId });

    // Get evaluation status from DynamoDB
    const status = await getEvaluationStatus(evaluationId);

    if (!status) {
      logger.info('Evaluation not found', { evaluationId });
      return {
        statusCode: 404,
        headers: corsHeaders(event.headers?.origin || event.headers?.Origin),
        body: JSON.stringify({ error: 'Evaluation not found' }),
      };
    }

    // PACE is a shared compliance workspace: list-evaluations and
    // get-evaluation-results expose every evaluation to any signed-in
    // user, so status polling must too — otherwise a user can open an
    // evaluation from the shared list but its status poll 403s (#117).
    // Ownership is still enforced on the mutating path (delete).

    logger.info('Evaluation status retrieved', { evaluationId, status: status.status });

    return {
      statusCode: 200,
      headers: corsHeaders(event.headers?.origin || event.headers?.Origin),
      body: JSON.stringify(status),
    };
  } catch (error) {
    logger.error('Error getting evaluation status', { error });
    return {
      statusCode: 500,
      headers: corsHeaders(event.headers?.origin || event.headers?.Origin),
      body: JSON.stringify({ error: 'Internal server error' }),
    };
  }
};
