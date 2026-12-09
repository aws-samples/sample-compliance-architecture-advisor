import { APIGatewayProxyEvent, APIGatewayProxyResult } from 'aws-lambda';
import { corsHeaders } from '../../lib/cors.js';

/**
 * GET /api/config
 *
 * Returns public (non-secret) deployment configuration to the frontend
 * at runtime, eliminating the need for build-time VITE_* injection.
 *
 * Values come from Lambda environment variables set by CDK.
 */
export const handler = async (event: APIGatewayProxyEvent): Promise<APIGatewayProxyResult> => {
  const config = {
    userPoolId: process.env.USER_POOL_ID ?? '',
    userPoolClientId: process.env.USER_POOL_CLIENT_ID ?? '',
    authProvider: process.env.AUTH_PROVIDER ?? 'ldap',
    hostedUiUrl: process.env.HOSTED_UI_URL ?? '',
    partition: process.env.PARTITION ?? 'aws',
    region: process.env.AWS_REGION ?? 'us-east-1',
  };

  return {
    statusCode: 200,
    headers: {
      ...corsHeaders(event.headers?.origin || event.headers?.Origin),
      'Cache-Control': 'public, max-age=300',
    },
    body: JSON.stringify(config),
  };
};
