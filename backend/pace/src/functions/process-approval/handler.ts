/**
 * process-approval worker (pace-review-and-adjudication; async-split fix #SPLIT).
 *
 * The SLOW TAIL of the approve path, invoked asynchronously (InvocationType
 * 'Event') by the approve-evaluation handler AFTER the synchronous gate has
 * passed and the approver has been recorded (reviewStatus `in_review`). This is
 * NOT an API Gateway handler — it takes a plain event, not an APIGW proxy
 * event, and returns void.
 *
 * WHY THIS EXISTS
 * ---------------
 * Remediation is a second Bedrock call that runs for minutes; the PACE HTTP API
 * caps a request at 29s. Running remediate+publish inside the HTTP request
 * always 503'd the client even when the Lambda completed. This worker runs that
 * tail off the request path, exactly mirroring the shipped
 * `start-evaluation → process-evaluation` async pattern.
 *
 * WHAT IT DOES
 * ------------
 * Parses the evaluationId from the async event, assembles the publish target
 * from shared PACE environment variables, and calls `processApproval`. The
 * action reloads the persisted approver and lifecycle state and then recomputes
 * all data-dependent gates before it remediates or publishes.
 *
 * IDEMPOTENCY: Lambda delivers 'Event' invokes at-least-once, so a duplicate
 * delivery of an already-`published` evaluation must be a clean no-op.
 * `processApproval` enforces this with a terminal-state guard; this handler
 * logs the suppression and returns.
 *
 * FAIL LOUDLY: on any failure, log at error. `processApproval` is fail-closed —
 * a remediation failure marks the evaluation `failed`, retains the dispositions,
 * and does NOT publish — so a thrown error here means the evaluation did not
 * publish, which is the safe outcome.
 *
 * Offline-testable via the injectable `deps` seam (`!22`).
 */

import { Logger } from '@aws-lambda-powertools/logger';
import { processApproval, type PublishConfig } from '../../lib/approval.js';

const logger = new Logger({ serviceName: 'process-approval-handler' });

/**
 * Injectable seam (`!22`: no module mocking; tests overwrite properties).
 * The single action-layer call goes through here; the action layer's own
 * `deps` stubs the Bedrock/publish/dynamo boundary in its tests.
 */
export const deps = {
  processApproval,
};

interface ProcessApprovalEvent {
  evaluationId: string;
}

export const handler = async (event: ProcessApprovalEvent): Promise<void> => {
  const { evaluationId } = event ?? ({} as ProcessApprovalEvent);

  logger.info('Processing approval tail', { evaluationId });

  if (!evaluationId) {
    logger.error('process-approval invoked with a malformed event', {
      hasEvaluationId: Boolean(evaluationId),
    });
    return;
  }

  // --- Publish target from env (never from the body) --------------------
  // Bucket/prefix/kb/dataSource all come from the shared PACE env vars set in
  // pace_compute.py; the shared pace_role already grants Bedrock InvokeModel
  // (remediation), S3 (publish), and StartIngestionJob (KB, when kb_enabled).
  const publishConfig: PublishConfig = {
    bucket: process.env.DOCUMENTS_BUCKET ?? '',
    prefix: process.env.VALIDATED_PREFIX ?? 'validated-services/',
    kbId: process.env.KB_ID ?? '',
    dataSourceId: process.env.VALIDATED_DATA_SOURCE_ID ?? '',
  };

  try {
    const result = await deps.processApproval(evaluationId, publishConfig);

    if (result.alreadyPublished) {
      logger.info('process-approval: duplicate delivery suppressed (already published)', {
        evaluationId,
      });
      return;
    }

    logger.info('process-approval: evaluation published', {
      evaluationId,
      s3Key: result.s3Key,
    });
  } catch (error) {
    // Fail-closed by construction: processApproval already marked the
    // evaluation `failed` on a remediation failure and did NOT publish. Log
    // loudly so the failure is visible; do not swallow it silently.
    logger.error('process-approval failed; evaluation NOT published', {
      evaluationId,
      error,
    });
    throw error;
  }
};
