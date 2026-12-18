import { getUserId } from '../../lib/auth-claims.js';
import { APIGatewayProxyEvent, APIGatewayProxyResult } from 'aws-lambda';
import { Logger } from '@aws-lambda-powertools/logger';
import { getEvaluationStatus, getEvaluationResults } from '../../lib/dynamo-client.js';
import { corsHeaders } from '../../lib/cors.js';

const logger = new Logger({ serviceName: 'get-evaluation-results-handler' });

/**
 * Lambda handler for getting evaluation results
 * GET /api/evaluations/{id}/results
 * Returns combined metadata + results
 */
export const handler = async (event: APIGatewayProxyEvent): Promise<APIGatewayProxyResult> => {
  logger.info('Get evaluation results request', {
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

    // Extract evaluation ID from path parameters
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

    logger.info('Fetching evaluation results', { evaluationId });

    // Get evaluation status for metadata
    const status = await getEvaluationStatus(evaluationId);

    if (!status) {
      logger.info('Evaluation not found', { evaluationId });
      return {
        statusCode: 404,
        headers: corsHeaders(event.headers?.origin || event.headers?.Origin),
        body: JSON.stringify({ error: 'Evaluation not found' }),
      };
    }

    // Evaluations are shared across all authenticated users in the
    // compliance workspace. No per-user ownership check.

    // Get evaluation results
    const results = await getEvaluationResults(evaluationId);

    if (!results) {
      logger.info('Evaluation results not found', { evaluationId });
      return {
        statusCode: 404,
        headers: corsHeaders(event.headers?.origin || event.headers?.Origin),
        body: JSON.stringify({ error: 'Evaluation results not found' }),
      };
    }

    // Combine metadata and results
    const response = {
      evaluationId,
      status: status.status,
      currentStage: status.currentStage,
      serviceName: status.serviceName,
      createdAt: status.createdAt,
      results,
    };

    logger.info('Evaluation results retrieved', {
      evaluationId,
      gapCount: results.gaps.length,
      strengthCount: results.strengths.length,
    });

    return {
      statusCode: 200,
      headers: corsHeaders(event.headers?.origin || event.headers?.Origin),
      body: JSON.stringify(response),
    };
  } catch (error) {
    logger.error('Error getting evaluation results', { error });
    return {
      statusCode: 500,
      headers: corsHeaders(event.headers?.origin || event.headers?.Origin),
      body: JSON.stringify({ error: 'Internal server error' }),
    };
  }
};
