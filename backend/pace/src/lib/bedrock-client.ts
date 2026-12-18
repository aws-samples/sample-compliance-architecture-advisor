import {
  BedrockRuntimeClient,
  ConverseCommand,
  type Message,
  type ConversationRole,
} from '@aws-sdk/client-bedrock-runtime';
import { Logger } from '@aws-lambda-powertools/logger';
import { z } from 'zod';
import {
  AssessmentOutputSchema,
  RemediationOutputSchema,
  type AnalysisOutput,
  type RemediationOutput,
} from './analysis-schema.js';
import { BEDROCK_CLIENT_CONFIG } from './aws-client-config.js';

const logger = new Logger({ serviceName: 'bedrock-client' });

/**
 * IMPORTANT: CUI Boundary Documentation
 *
 * PACE does NOT handle or generate Controlled Unclassified Information (CUI).
 * All policies used are synthetic/non-classified test data.
 *
 * If customer needs to process real CUI:
 * - Deploy to AWS GovCloud (IL4/IL5 regions) required
 * - Implement additional data handling controls per NIST 800-171
 * - Review Bedrock abuse detection implications for CUI workloads
 */

// Bedrock model configuration. Read from env so govcloud/iso deploys
// use the configured model + region instead of the commercial defaults
// (#42). Lambda sets AWS_REGION automatically; MODEL_ID is injected by
// the CDK compute construct.
export const BEDROCK_CONFIG = {
  modelId: process.env.MODEL_ID || 'us.anthropic.claude-sonnet-4-6',
  region: process.env.AWS_REGION || 'us-east-1',
  guardrailIdentifier: process.env.GUARDRAIL_ID || '',
  // Must track the deployed guardrail's published version (#30). CDK
  // injects the CfnGuardrail's real version; falling back to a
  // hardcoded 'DRAFT' would fail against a published guardrail.
  guardrailVersion: process.env.GUARDRAIL_VERSION || 'DRAFT',
};

/**
 * Create Bedrock Runtime client configured for the deploy region
 * @returns BedrockRuntimeClient instance
 */
export function createBedrockClient(): BedrockRuntimeClient {
  return new BedrockRuntimeClient({
    region: BEDROCK_CONFIG.region,
    // Transport timeouts/retries (#96). NOTE: the application-level
    // re-prompt loop in invokeStructuredAnalysis below is a DIFFERENT
    // concern (schema/token failures) and does not bound socket time.
    // See BEDROCK_CLIENT_CONFIG for the combined worst-case budget.
    ...BEDROCK_CLIENT_CONFIG,
  });
}

/**
 * Invoke Claude via Bedrock Converse API with Guardrail protection
 *
 * This helper wraps the ConverseCommand with guardrailConfig attached.
 * Guardrails provide defense-in-depth against prompt injection attacks (PITFALL 2).
 *
 * @param client BedrockRuntimeClient instance
 * @param messages Conversation messages array
 * @param systemPrompt Optional system prompt
 * @returns Converse API response
 */
export async function invokeWithGuardrail(
  client: BedrockRuntimeClient,
  messages: Message[],
  systemPrompt?: string
) {
  try {
    logger.info('Invoking Bedrock with Guardrail', {
      modelId: BEDROCK_CONFIG.modelId,
      guardrailId: BEDROCK_CONFIG.guardrailIdentifier,
      messageCount: messages.length,
    });

    const command = new ConverseCommand({
      modelId: BEDROCK_CONFIG.modelId,
      messages,
      system: systemPrompt ? [{ text: systemPrompt }] : undefined,
      inferenceConfig: {
        maxTokens: 4096,
        temperature: 0.3, // Lower temperature for compliance analysis (more deterministic)
      },
      // Only attach guardrailConfig when a real ID is configured.
      // Bedrock rejects an empty identifier as "invalid"; we want
      // unconfigured = no guardrail, not a hard failure.
      ...(BEDROCK_CONFIG.guardrailIdentifier
        ? {
            guardrailConfig: {
              guardrailIdentifier: BEDROCK_CONFIG.guardrailIdentifier,
              guardrailVersion: BEDROCK_CONFIG.guardrailVersion,
            },
          }
        : {}),
    });

    const response = await client.send(command);

    logger.info('Bedrock invocation successful', {
      stopReason: response.stopReason,
      usage: response.usage,
    });

    return response;
  } catch (error) {
    logger.error('Bedrock invocation failed', { error });
    throw error;
  }
}

/**
 * Invoke Bedrock for a structured JSON result with retry logic, validated
 * against a caller-supplied Zod schema.
 *
 * This is the shared machinery behind every structured PACE Bedrock call
 * (assessment phase and remediation phase). It runs the Converse call at
 * temperature 0.3 and enforces the same three protections regardless of
 * which schema is being produced:
 *   - `guardrail_intervened` is non-retryable (throws GuardrailBlockedError).
 *   - `max_tokens` truncation doubles the budget and retries; a partial is
 *     never returned.
 *   - the parsed JSON is validated against `schema` with up to 3 re-prompts;
 *     an unvalidated/partial result is never returned.
 *
 * The ONLY thing that varies between callers is the schema and the prompt.
 * Extracting this keeps the assessment and remediation phases sharing one
 * copy of the guardrail/truncation/re-prompt loop rather than duplicating it
 * (pace-review-and-adjudication task 1.2).
 *
 * @param client BedrockRuntimeClient instance
 * @param systemPrompt System prompt — the sole source of instructions
 * @param userMessage User message (untrusted free-text must be fenced by the caller)
 * @param schema Zod schema the model output must satisfy
 * @param label Log label identifying the phase (e.g. 'assessment', 'remediation')
 * @returns The validated, schema-typed output
 */
export async function invokeStructured<T>(
  client: BedrockRuntimeClient,
  systemPrompt: string,
  userMessage: string,
  schema: z.ZodType<T>,
  label = 'structured analysis'
): Promise<T> {
  const maxRetries = 3;
  let currentMaxTokens = 16384;

  for (let attempt = 1; attempt <= maxRetries; attempt++) {
    try {
      logger.info('Invoking structured analysis', {
        label,
        attempt,
        maxRetries,
        maxTokens: currentMaxTokens,
      });

      const command = new ConverseCommand({
        modelId: BEDROCK_CONFIG.modelId,
        messages: [
          {
            role: 'user',
            content: [{ text: userMessage }],
          },
        ],
        system: [{ text: systemPrompt }],
        inferenceConfig: {
          maxTokens: currentMaxTokens,
          temperature: 0.3,
        },
        // Only attach guardrailConfig when a real ID is configured.
        // See note in invokeWithGuardrail above.
        ...(BEDROCK_CONFIG.guardrailIdentifier
          ? {
              guardrailConfig: {
                guardrailIdentifier: BEDROCK_CONFIG.guardrailIdentifier,
                guardrailVersion: BEDROCK_CONFIG.guardrailVersion,
              },
            }
          : {}),
      });

      const response = await client.send(command);

      // Log token usage for cost monitoring
      logger.info('Bedrock response received', {
        attempt,
        inputTokens: response.usage?.inputTokens,
        outputTokens: response.usage?.outputTokens,
        stopReason: response.stopReason,
      });

      // Handle Guardrail intervention - do not retry
      if (response.stopReason === 'guardrail_intervened') {
        logger.error('Guardrail blocked request - content policy violation', {
          attempt,
        });
        // Throw special error type that caller can detect
        const error = new Error(
          'Guardrail blocked the request. Policy document may contain restricted content.'
        );
        error.name = 'GuardrailBlockedError';
        throw error;
      }

      // Handle token truncation - retry with increased maxTokens
      if (response.stopReason === 'max_tokens') {
        logger.warn('Response truncated due to max_tokens', {
          attempt,
          currentMaxTokens,
        });

        if (attempt < maxRetries) {
          currentMaxTokens = Math.min(currentMaxTokens * 2, 65536);
          logger.info('Retrying with increased maxTokens', { maxTokens: currentMaxTokens });
          await new Promise((resolve) => setTimeout(resolve, 1000 * Math.pow(2, attempt - 1)));
          continue;
        }

        throw new Error(
          'Analysis output was truncated. Consider evaluating against fewer frameworks.'
        );
      }

      // Extract and parse JSON response
      const outputText = response.output?.message?.content?.[0]?.text || '';

      if (!outputText) {
        throw new Error('Empty response from Bedrock');
      }

      // Strip markdown code fences if present (e.g., ```json ... ```)
      const jsonText = outputText
        .replace(/^```(?:json)?\s*\n?/i, '')
        .replace(/\n?```\s*$/i, '')
        .trim();

      // Parse JSON
      let jsonOutput: unknown;
      try {
        jsonOutput = JSON.parse(jsonText);
      } catch (parseError) {
        logger.error('Failed to parse JSON output', {
          attempt,
          error: parseError,
          outputText: outputText.substring(0, 500),
        });

        if (attempt < maxRetries) {
          await new Promise((resolve) => setTimeout(resolve, 1000 * Math.pow(2, attempt - 1)));
          continue;
        }
        throw new Error('Invalid JSON in AI response after all retries');
      }

      // Validate with the caller-supplied Zod schema. Never persist /
      // return a result that does not satisfy the schema — cite-or-fail
      // and every other required field is enforced here.
      const validatedOutput = schema.parse(jsonOutput);

      logger.info('Analysis validation successful', { label, attempt });
      return validatedOutput;
    } catch (error) {
      logger.warn('Analysis attempt failed', {
        attempt,
        maxRetries,
        error: error instanceof Error ? error.message : 'Unknown error',
      });

      // If Zod validation failed, retry if not last attempt
      if (error instanceof z.ZodError) {
        logger.error('Zod validation errors', {
          issues: error.issues,
        });

        if (attempt === maxRetries) {
          throw new Error(
            `Analysis output validation failed after ${maxRetries} attempts. The AI response did not match the expected schema.`
          );
        }

        // Exponential backoff before retry
        await new Promise((resolve) => setTimeout(resolve, 1000 * Math.pow(2, attempt - 1)));
        continue;
      }

      // Non-validation errors (network, guardrail, etc.) should fail immediately
      throw error;
    }
  }

  throw new Error(`Analysis failed after ${maxRetries} attempts`);
}

/**
 * Invoke Bedrock for the ASSESSMENT phase (phase 1).
 *
 * Thin wrapper over `invokeStructured` pinned to `AssessmentOutputSchema`.
 * Signature and behavior are unchanged from before the assess/remediate
 * split — callers (process-evaluation) keep working untouched.
 *
 * @returns Validated assessment-phase output (findings only, no
 *   remediation). Validated against AssessmentOutputSchema — phase-1
 *   assessment does not produce per-gap remediation or the prioritized
 *   plan (pace-review-and-adjudication task 1.1). The result is a valid
 *   AnalysisOutput (remediation fields are optional on that superset).
 */
export async function invokeStructuredAnalysis(
  client: BedrockRuntimeClient,
  systemPrompt: string,
  userMessage: string
): Promise<AnalysisOutput> {
  return invokeStructured(
    client,
    systemPrompt,
    userMessage,
    AssessmentOutputSchema,
    'assessment'
  );
}

/**
 * Invoke Bedrock for the REMEDIATION phase (phase 2).
 *
 * Thin wrapper over `invokeStructured` pinned to `RemediationOutputSchema`.
 * Given a system prompt + user message describing the set of `open` gaps,
 * it returns the per-gap remediation snippets and the prioritized plan.
 * It reuses the exact same guardrail / truncation / re-prompt machinery as
 * the assessment phase — nothing is weakened for the second call
 * (pace-review-and-adjudication task 1.2).
 */
export async function invokeRemediation(
  client: BedrockRuntimeClient,
  systemPrompt: string,
  userMessage: string
): Promise<RemediationOutput> {
  return invokeStructured(
    client,
    systemPrompt,
    userMessage,
    RemediationOutputSchema,
    'remediation'
  );
}
