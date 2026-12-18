// Shared transport-level timeout + retry configuration for AWS SDK v3
// clients (#96).
//
// Without this, every client uses the SDK defaults: no explicit socket
// timeout, so a hung connection can consume the entire Lambda budget and
// return nothing. These presets bound each individual HTTP attempt and
// cap the retry count so the WORST-CASE total stays strictly BELOW the
// CDK Lambda timeout for every function that uses the client
// (infra/stacks/constructs/pace_compute.py PACE_FUNCTIONS).
//
// NOTE: this is TRANSPORT-level retry (connection/5xx/throttling,
// handled inside the SDK). It is distinct from the APPLICATION-level
// retry in bedrock-client.invokeStructuredAnalysis, which re-prompts the
// model when the response fails schema validation or hits max_tokens.
// The two compose multiplicatively — see BEDROCK below.
//
// A preset is a plain object, deliberately: the SDK client constructors
// accept `requestHandler` as a NodeHttpHandler options bag, so no
// @smithy/node-http-handler dependency is needed.

export interface AwsTransportConfig {
  /** Total HTTP attempts per SDK call, including the first (1 = no retry). */
  maxAttempts: number;
  requestHandler: {
    /** Socket-inactivity/response timeout for a single attempt, ms. */
    requestTimeout: number;
    /** TCP+TLS connection-establishment timeout, ms. */
    connectionTimeout: number;
  };
}

function transport(
  maxAttempts: number,
  requestTimeout: number,
  connectionTimeout: number,
): AwsTransportConfig {
  return { maxAttempts, requestHandler: { requestTimeout, connectionTimeout } };
}

/**
 * For clients reachable from the 10s-timeout Lambdas (presigned-url,
 * frameworks, get-status, get-results, delete, list-evaluations,
 * list-audit, evaluation-stats).
 *
 * Worst case: 3 x 2.5s = 7.5s plus ~0.3s of SDK backoff < 10s.
 *
 * dynamo-client is shared by both the 10s handlers and the 900s
 * process-evaluation handler, so it must be sized for the TIGHTEST
 * consumer — this one.
 */
export const FAST_CLIENT_CONFIG = transport(3, 2_500, 1_000);

/**
 * For clients only reachable from the 30s-timeout Lambdas
 * (list-policies, create-policy, start-evaluation).
 *
 * Worst case: 3 x 5s = 15s plus backoff < 30s.
 */
export const STANDARD_CLIENT_CONFIG = transport(3, 5_000, 2_000);

/**
 * For clients only reachable from process-evaluation (900s): fetching
 * policy documents from S3, writing the validated-service doc, starting
 * the KB ingestion job.
 *
 * Worst case: 3 x 30s = 90s plus backoff << 900s.
 */
export const LONG_CLIENT_CONFIG = transport(3, 30_000, 5_000);

/**
 * Bedrock Converse from process-evaluation (900s Lambda timeout). A large
 * structured analysis across all loaded frameworks legitimately runs
 * past 2 minutes, so the earlier 120s per-attempt budget was cutting
 * real requests off ("stream timed out because of no activity for
 * 120000 ms"). Raise the per-attempt request timeout to 240s and drop
 * transport retries to 1 to keep the worst case bounded.
 *
 * Worst case: 3 app-level re-prompts (invokeStructuredAnalysis) x 1
 * transport attempt x 240s = 720s, plus ~3s backoff = ~723s < 900s.
 * The application layer already rethrows non-schema errors immediately,
 * so dropping the transport retry only affects Bedrock throttling, which
 * is rare on the inference profile.
 */
export const BEDROCK_CLIENT_CONFIG = transport(1, 240_000, 5_000);
