import { getUserId } from '../../lib/auth-claims.js';
import { APIGatewayProxyEvent, APIGatewayProxyResult } from 'aws-lambda';
import { Logger } from '@aws-lambda-powertools/logger';
import { listEvaluations } from '../../lib/dynamo-client.js';
import { corsHeaders } from '../../lib/cors.js';

const logger = new Logger({ serviceName: 'evaluation-stats-handler' });

/**
 * Injectable seam (`!22` convention: no module mocking; tests overwrite the
 * properties of this object) so the stats aggregation is offline-testable.
 */
export const deps = {
  listEvaluations,
};

/**
 * GET /api/pace/evaluations/stats
 *
 * Returns an aggregate rollup of evaluation statuses — single query,
 * computed server-side so the dashboard doesn't fetch 50 items to
 * render 4 numbers.
 */
export const handler = async (event: APIGatewayProxyEvent): Promise<APIGatewayProxyResult> => {
  try {
    const userId = getUserId(event);
    if (!userId) {
      return {
        statusCode: 401,
        headers: corsHeaders(event.headers?.origin || event.headers?.Origin),
        body: JSON.stringify({ error: 'Unauthorized' }),
      };
    }

    const evaluations = await deps.listEvaluations(userId);

    // A "validated service" is EITHER a legacy finished assessment
    // (`status === 'complete'`) OR a review-published eval
    // (`reviewStatus === 'published'`, whose assessment `status` stays
    // `'pending_review'` — the review layer never flips it). This MUST match
    // the dashboard list's `isValidatedService` predicate
    // (frontend/pace-ui/src/lib/dashboard-filters.ts); counting only
    // `status === 'complete'` here is what made the summary cards read 0 while
    // the list below correctly showed the published services.
    const completed = evaluations.filter(
      (e) =>
        e.status === 'complete' ||
        (e as { reviewStatus?: string }).reviewStatus === 'published'
    );
    const verdictCounts: Record<string, number> = {};
    let lastEvaluatedAt: string | null = null;

    for (const e of completed) {
      const verdict = (e as any).complianceVerdict ?? 'unknown';
      verdictCounts[verdict] = (verdictCounts[verdict] || 0) + 1;
      if (!lastEvaluatedAt || e.completedAt! > lastEvaluatedAt) {
        lastEvaluatedAt = e.completedAt ?? e.createdAt;
      }
    }

    const stats = {
      total: completed.length,
      approved: verdictCounts['PASS'] ?? verdictCounts['approved'] ?? 0,
      conditionally_approved: verdictCounts['PARTIAL'] ?? verdictCounts['conditionally_approved'] ?? 0,
      not_approved: verdictCounts['FAIL'] ?? verdictCounts['not_approved'] ?? 0,
      lastEvaluatedAt,
    };

    logger.info('Stats computed', { stats });

    return {
      statusCode: 200,
      headers: corsHeaders(event.headers?.origin || event.headers?.Origin),
      body: JSON.stringify(stats),
    };
  } catch (error) {
    logger.error('Error computing stats', { error });
    return {
      statusCode: 500,
      headers: corsHeaders(event.headers?.origin || event.headers?.Origin),
      body: JSON.stringify({ error: 'Internal server error' }),
    };
  }
};
