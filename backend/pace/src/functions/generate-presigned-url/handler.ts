import { getUserId, isPaceAdmin, PACE_ADMIN_GROUP } from '../../lib/auth-claims.js';
import { APIGatewayProxyEvent, APIGatewayProxyResult } from 'aws-lambda';
import { Logger } from '@aws-lambda-powertools/logger';
import { z } from 'zod';
import { generatePresignedUploadUrl } from '../../lib/s3-presigner.js';
import { corsHeaders } from '../../lib/cors.js';

const logger = new Logger({ serviceName: 'presigned-url-handler' });

// Validation schema for request body
const requestSchema = z.object({
  filename: z.string().trim().min(1, 'Filename is required').max(255),
  contentType: z.string().refine(
    (type) => type === 'text/markdown' || type === 'text/plain',
    {
      message: 'Content type must be text/markdown or text/plain',
    }
  ),
});

/**
 * Lambda handler for generating presigned S3 upload URLs
 * POST /api/presigned-url
 * Body: { filename: string, contentType: string }
 * Returns: { presignedUrl: string, s3Key: string }
 */
export const handler = async (event: APIGatewayProxyEvent): Promise<APIGatewayProxyResult> => {
  logger.info('Presigned URL request', {
    path: event.path,
    method: event.httpMethod,
  });

  // Handle OPTIONS preflight
  if (event.httpMethod === 'OPTIONS') {
    return {
      statusCode: 200,
      headers: corsHeaders(event.headers?.origin || event.headers?.Origin),
      body: '',
    };
  }

  try {
    // Extract userId from Cognito authorizer claims
    const userId = getUserId(event);

    if (!userId) {
      logger.warn('Missing userId in authorizer claims');
      return {
        statusCode: 401,
        headers: corsHeaders(event.headers?.origin || event.headers?.Origin),
        body: JSON.stringify({
          error: 'Unauthorized',
          message: 'User ID not found in authentication token',
        }),
      };
    }

    if (!isPaceAdmin(event)) {
      return {
        statusCode: 403,
        headers: corsHeaders(event.headers?.origin || event.headers?.Origin),
        body: JSON.stringify({
          error: `Forbidden - the ${PACE_ADMIN_GROUP} role is required to upload policies`,
        }),
      };
    }

    // Parse and validate request body
    if (!event.body) {
      logger.warn('Missing request body');
      return {
        statusCode: 400,
        headers: corsHeaders(event.headers?.origin || event.headers?.Origin),
        body: JSON.stringify({
          error: 'Bad Request',
          message: 'Request body is required',
        }),
      };
    }

    let body;
    try {
      body = JSON.parse(event.body);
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

    const parseResult = requestSchema.safeParse(body);

    if (!parseResult.success) {
      logger.warn('Invalid request body', { errors: parseResult.error.issues });
      return {
        statusCode: 400,
        headers: corsHeaders(event.headers?.origin || event.headers?.Origin),
        body: JSON.stringify({
          error: 'Validation Error',
          details: parseResult.error.issues,
        }),
      };
    }

    const { filename, contentType } = parseResult.data;

    // Generate presigned URL
    const result = await generatePresignedUploadUrl(userId, filename, contentType);

    logger.info('Presigned URL generated', { userId, filename });

    return {
      statusCode: 200,
      headers: corsHeaders(event.headers?.origin || event.headers?.Origin),
      body: JSON.stringify(result),
    };
  } catch (error) {
    logger.error('Error processing presigned URL request', { error });

    return {
      statusCode: 500,
      headers: corsHeaders(event.headers?.origin || event.headers?.Origin),
      body: JSON.stringify({ error: 'Internal Server Error' }),
    };
  }
};
