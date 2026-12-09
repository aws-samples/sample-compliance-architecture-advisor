import { getUserId } from '../../lib/auth-claims.js';
import { APIGatewayProxyEvent, APIGatewayProxyResult } from 'aws-lambda';
import { Logger } from '@aws-lambda-powertools/logger';
import { getEvaluationStatus, deleteEvaluation, recordAuditEntry } from '../../lib/dynamo-client.js';
import { corsHeaders } from '../../lib/cors.js';

const logger = new Logger({ serviceName: 'delete-evaluation-handler' });

const DELETABLE_STATUSES = ['failed', 'complete', 'pending'];

export const handler = async (event: APIGatewayProxyEvent): Promise<APIGatewayProxyResult> => {
  logger.info('Delete evaluation request', {
    path: event.path,
    method: event.httpMethod,
    pathParameters: event.pathParameters,
  });

  try {
    const userId = getUserId(event);
    if (!userId) {
      return {
        statusCode: 401,
        headers: corsHeaders(event.headers?.origin || event.headers?.Origin),
        body: JSON.stringify({ error: 'Unauthorized - missing user ID' }),
      };
    }

    const evaluationId =
      event.pathParameters?.evaluationId ?? event.pathParameters?.id;
    if (!evaluationId) {
      return {
        statusCode: 400,
        headers: corsHeaders(event.headers?.origin || event.headers?.Origin),
        body: JSON.stringify({ error: 'Evaluation ID is required' }),
      };
    }

    const status = await getEvaluationStatus(evaluationId);

    if (!status) {
      return {
        statusCode: 404,
        headers: corsHeaders(event.headers?.origin || event.headers?.Origin),
        body: JSON.stringify({ error: 'Evaluation not found' }),
      };
    }

    if (status.userId !== userId) {
      return {
        statusCode: 403,
        headers: corsHeaders(event.headers?.origin || event.headers?.Origin),
        body: JSON.stringify({ error: 'Forbidden - not authorized to delete this evaluation' }),
      };
    }

    if (!DELETABLE_STATUSES.includes(status.status)) {
      return {
        statusCode: 409,
        headers: corsHeaders(event.headers?.origin || event.headers?.Origin),
        body: JSON.stringify({
          error: `Cannot delete evaluation in '${status.status}' status. Only failed, complete, or pending evaluations can be deleted.`,
        }),
      };
    }

    await deleteEvaluation(evaluationId);

    try {
      await recordAuditEntry(userId, 'evaluation_deleted', {
        evaluationId,
        serviceName: status.serviceName,
      });
    } catch (auditError) {
      logger.error('Failed to record audit entry', { evaluationId, error: auditError });
    }

    logger.info('Evaluation deleted', { evaluationId, userId });

    return {
      statusCode: 200,
      headers: corsHeaders(event.headers?.origin || event.headers?.Origin),
      body: JSON.stringify({ message: 'Evaluation deleted', evaluationId }),
    };
  } catch (error) {
    logger.error('Error deleting evaluation', { error });
    return {
      statusCode: 500,
      headers: corsHeaders(event.headers?.origin || event.headers?.Origin),
      body: JSON.stringify({ error: 'Internal server error' }),
    };
  }
};
