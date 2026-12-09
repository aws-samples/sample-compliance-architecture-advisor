import { corsHeaders } from '../../lib/cors.js';
import { APIGatewayProxyHandler } from 'aws-lambda';
import { Logger } from '@aws-lambda-powertools/logger';

const logger = new Logger({ serviceName: 'pace-health' });

export const handler: APIGatewayProxyHandler = async (event) => {
  logger.info('Health check requested', {
    requestId: event.requestContext.requestId,
  });

  const response = {
    status: 'healthy',
    timestamp: new Date().toISOString(),
    version: '1.0.0',
    region: process.env.AWS_REGION || 'unknown',
  };

  return {
    statusCode: 200,
    headers: corsHeaders(event.headers?.origin || event.headers?.Origin),
    body: JSON.stringify(response),
  };
};
