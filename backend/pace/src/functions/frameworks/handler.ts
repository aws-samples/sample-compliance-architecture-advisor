import { APIGatewayProxyEvent, APIGatewayProxyResult } from 'aws-lambda';
import { Logger } from '@aws-lambda-powertools/logger';
import { z } from 'zod';
import { corsHeaders } from '../../lib/cors.js';
import { getFrameworkById, listFrameworks } from '../../lib/dynamo-client.js';

// Response types (inline to avoid module resolution issues)
interface FrameworkMetadata {
  id: string;
  name: string;
  version: string;
  description: string;
  controlCount: number;
  s3Key: string;
  families: string[];
  createdAt: string;
  updatedAt: string;
}

interface FrameworkListResponse {
  frameworks: FrameworkMetadata[];
}

interface FrameworkDetailResponse {
  framework: FrameworkMetadata;
  contentUrl?: string;
}

const logger = new Logger({ serviceName: 'frameworks-handler' });

// Validation schema for framework ID
const frameworkIdSchema = z.string().min(1, 'Framework ID is required');

/**
 * Lambda handler for framework endpoints
 * - GET /api/frameworks - List all frameworks
 * - GET /api/frameworks/{id} - Get framework detail
 */
export const handler = async (event: APIGatewayProxyEvent): Promise<APIGatewayProxyResult> => {
  logger.info('Framework request', {
    path: event.path,
    method: event.httpMethod,
    pathParameters: event.pathParameters,
  });

  try {
    // Route based on path parameters
    const frameworkId = event.pathParameters?.id;

    if (!frameworkId) {
      // List all frameworks - GET /api/frameworks
      const frameworks = await listFrameworks();

      const response: FrameworkListResponse = {
        frameworks,
      };

      return {
        statusCode: 200,
        headers: corsHeaders(event.headers?.origin || event.headers?.Origin),
        body: JSON.stringify(response),
      };
    } else {
      // Get framework detail - GET /api/frameworks/{id}

      // Validate framework ID
      const parseResult = frameworkIdSchema.safeParse(frameworkId);
      if (!parseResult.success) {
        logger.warn('Invalid framework ID', { frameworkId, errors: parseResult.error.issues });
        return {
          statusCode: 400,
          headers: corsHeaders(event.headers?.origin || event.headers?.Origin),
          body: JSON.stringify({
            error: 'Invalid framework ID',
            details: parseResult.error.issues,
          }),
        };
      }

      const framework = await getFrameworkById(frameworkId);

      if (!framework) {
        logger.info('Framework not found', { frameworkId });
        return {
          statusCode: 404,
          headers: corsHeaders(event.headers?.origin || event.headers?.Origin),
          body: JSON.stringify({
            error: 'Framework not found',
            frameworkId,
          }),
        };
      }

      const response: FrameworkDetailResponse = {
        framework,
        // contentUrl could be added later for pre-signed S3 URL access
      };

      return {
        statusCode: 200,
        headers: corsHeaders(event.headers?.origin || event.headers?.Origin),
        body: JSON.stringify(response),
      };
    }
  } catch (error) {
    logger.error('Error processing framework request', { error });

    return {
      statusCode: 500,
      headers: corsHeaders(event.headers?.origin || event.headers?.Origin),
      body: JSON.stringify({ error: 'Internal server error' }),
    };
  }
};
