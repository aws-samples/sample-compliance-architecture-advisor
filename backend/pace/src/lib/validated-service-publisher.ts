/**
 * The validated-service publisher — the ONE write onto the PACE→ArchitectIQ
 * grounding boundary (`validated-services/{slug}.md` + KB re-ingest).
 *
 * SINGLE CALL SITE — publication is reachable ONLY from the approval path
 * -----------------------------------------------------------------------
 * `publishValidatedService` MUST be invoked from exactly ONE production place:
 * the APPROVE action in `lib/approval.ts`, behind every publish gate
 * (all-dispositioned, no open flags, justifications present, separation of
 * duties). The assessment worker (`functions/process-evaluation/handler.ts`)
 * deliberately does NOT wire this into its `deps` seam and never publishes —
 * assessment lands an evaluation in `pending_review` (pace-review-and-
 * adjudication tasks 1.3 + 10, Req 9.1). This is the core product invariant:
 * ArchitectIQ grounds on the human-ADJUDICATED posture, never on raw AI output.
 *
 * Two tests lock the invariant so it cannot silently regress:
 *   - `process-evaluation/handler.test.ts` asserts the assessment worker's
 *     `deps` does NOT carry `publishValidatedService` (the assessment path
 *     cannot publish); and
 *   - `approval.test.ts` asserts the approve flow is the path that DOES call it,
 *     and only after the gates pass and remediation succeeds.
 *
 * Do NOT add a second production call site. If a new path ever needs to
 * publish, it must route through the approval gate, not around it.
 */
import { S3Client, PutObjectCommand } from '@aws-sdk/client-s3';
import {
  BedrockAgentClient,
  StartIngestionJobCommand,
} from '@aws-sdk/client-bedrock-agent';
import { Logger } from '@aws-lambda-powertools/logger';
import type { AnalysisOutput } from './analysis-schema.js';
import { computeCanonicalVerdict } from './verdict.js';
import { LONG_CLIENT_CONFIG } from './aws-client-config.js';

const logger = new Logger({ serviceName: 'validated-service-publisher' });

// Both clients are only reached from process-evaluation (900s), so they
// take the long preset. AWS_REGION was previously omitted entirely
// (#96) — the SDK fell back to its own region resolution chain, which
// is not guaranteed to match the deploy region in govcloud/iso.
const s3 = new S3Client({
  region: process.env.AWS_REGION,
  ...LONG_CLIENT_CONFIG,
});
const bedrockAgent = new BedrockAgentClient({
  region: process.env.AWS_REGION,
  ...LONG_CLIENT_CONFIG,
});

/**
 * A finding excluded because it is not applicable or is satisfied by a
 * compensating control. Accepted risk is deliberately not an exclusion: the
 * unmet requirement remains in `results.gaps` and therefore in the verdict.
 *
 * `dismissed` findings are intentionally NOT represented here: the disposition
 * model removes a dismissed finding from the set entirely (it lives only in the
 * immutable snapshot), so it never reaches the published grounding document.
 *
 * Not-applicable and compensated findings are excluded from pass/fail and are
 * preserved in the review/audit record. Accepted risk is represented as a
 * counted gap with its disposition metadata, because the requirement remains
 * unmet.
 */
export interface AdjudicatedExclusion {
  /** A disposition that removes a satisfied or inapplicable requirement. */
  state: 'not_applicable' | 'compensating_control';
  framework: string;
  dimension: string;
  finding: string;
  policyCitation: string;
  /** Required for every non-`open` disposition (schema-enforced on write). */
  justification: string;
  /** Optional authority reference (e.g. an AO memo id) for `risk_accepted`. */
  authorityRef?: string;
  /** Optional ISO date for a time-boxed `risk_accepted`. */
  expiry?: string;
}

export interface PublishOptions {
  bucket: string;
  prefix: string;
  kbId: string;
  dataSourceId: string;
  serviceName: string;
  evaluatedBy: string;
  evaluationId: string;
  /**
   * The ADJUDICATED analysis output: remediated open findings plus any
   * accepted-risk findings that remain active and counted. The document status
   * is derived from this complete unmet-requirement set.
   */
  results: AnalysisOutput;
  /**
   * Findings excluded because they are not applicable or are already covered
   * by a compensating control. Accepted risk is not included here; it remains
   * an active gap in `results`.
   */
  exclusions?: AdjudicatedExclusion[];
}


export const slugify = (s: string) =>
  s
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-+|-+$/g, '');

/**
 * Collect the distinct framework names an evaluation covered.
 *
 * #99: this used to be
 *   gaps.concat(strengths).flatMap(f => f.policyCitation.split(/\s+/).slice(0,1))
 * which took the FIRST WORD of the citation — so the citation
 * "NIST 800-171 3.13.10 - Key Management" produced the framework "NIST",
 * and "CMMC Level 3 AC.L2-3.1.1" produced "CMMC". The structured
 * `framework` field carries the real name, so use it.
 *
 * The two collections are mapped SEPARATELY and deliberately not
 * concat'd: GapFindingSchema.framework is required, but
 * StrengthFindingSchema.framework is optional, so the arrays have
 * different shapes (concat'ing them was also the source of the TS2769
 * overload error). Strengths with no framework contribute nothing rather
 * than emitting an empty YAML item — that is the fallback for the
 * optional field.
 */
export function collectFrameworks(results: AnalysisOutput): string[] {
  const fromGaps: Array<string | undefined> = results.gaps.map(
    (g) => g.framework,
  );
  const fromStrengths: Array<string | undefined> = results.strengths.map(
    (s) => s.framework,
  );

  const named = [...fromGaps, ...fromStrengths]
    .map((f) => (f ?? '').trim())
    .filter((f) => f.length > 0);

  return Array.from(new Set(named));
}

export function renderMarkdown(opts: PublishOptions): string {
  const { serviceName, evaluatedBy, results } = opts;
  const today = new Date().toISOString().slice(0, 10);
  const slug = slugify(serviceName);
  // The published status now uses the ONE canonical verdict rule
  // (verdict.ts) over the same gap set the on-screen verdict uses. This
  // resolves the display-vs-published divergence (task 2.2): the old
  // inline rule here was severity-only and ignored `isMitigatable`, so a
  // MITIGATABLE critical/high gap published `not_approved` while the UI
  // showed `conditionally_approved`. GapFinding is structurally
  // assignable to the rule's VerdictInputFinding (severity + isMitigatable).
  const status = computeCanonicalVerdict(results.gaps);

  const frameworks = collectFrameworks(results);
  // An empty block list would render `frameworks:` with nothing under
  // it, which YAML parses as null rather than an empty list.
  const frameworksYaml =
    frameworks.length === 0
      ? 'frameworks: []'
      : `frameworks:\n${frameworks.map((f) => `  - ${f}`).join('\n')}`;

  const gaps = results.gaps
    .map((g) => {
      const risk = g.disposition?.state === 'risk_accepted'
        ? ` **[Risk accepted until ${g.disposition.expiry ?? 'unspecified'} under ${g.disposition.authorityRef ?? 'unspecified authority'}; requirement remains unmet. Reason: ${g.disposition.justification ?? 'unspecified'}.]**`
        : '';
      return `- **${g.dimension}** (${g.severity}): ${g.finding} — _${g.policyCitation}_${risk}`;
    })
    .join('\n');
  const strengths = results.strengths
    .map(
      (s) =>
        `- **${s.dimension}**: ${s.finding} — _${s.policyCitation}_`,
    )
    .join('\n');
  // remediationSteps is produced by the remediation phase (phase 2) and
  // is absent on a phase-1 assessment output (pace-review-and-adjudication
  // task 1.1), so it is optional — guard before mapping. Task 2.2 will
  // revisit this file's status derivation; here we only keep it compiling.
  const remediation = (results.remediationSteps ?? [])
    .map(
      (r) =>
        `${r.step}. **(${r.priority})** ${r.action} _(effort: ${r.estimatedEffort})_`,
    )
    .join('\n');

  // Not-applicable and compensated findings are deliberately omitted from the
  // grounding document. Accepted-risk findings remain in `results.gaps` and
  // render above as active unmet requirements with their authority/expiry.

  return `---
service: ${serviceName}
slug: ${slug}
status: ${status}
evaluated_by: ${evaluatedBy}
evaluated_date: ${today}
${frameworksYaml}
---

# ${serviceName} — Compliance Evaluation

## Status: ${status}

## Strengths
${strengths || '_(none recorded)_'}

## Gaps & Required Controls
${gaps || '_(none recorded)_'}

## Remediation Steps
> **AI-generated, not reviewed.** These steps were generated by a model after approval and were not reviewed by a person. Review before use.

${remediation || '_(none recorded)_'}
`;
}

export async function publishValidatedService(
  opts: PublishOptions,
): Promise<{ s3Key: string; ingestionJobId: string | null }> {
  const slug = slugify(opts.serviceName);
  const s3Key = `${opts.prefix}${slug}.md`;
  const body = renderMarkdown(opts);

  await s3.send(
    new PutObjectCommand({
      Bucket: opts.bucket,
      Key: s3Key,
      Body: body,
      ContentType: 'text/markdown',
      Metadata: {
        evaluationId: opts.evaluationId,
        evaluatedBy: opts.evaluatedBy,
      },
    }),
  );
  logger.info('Published validated-services document', { s3Key });

  let ingestionJobId: string | null = null;
  if (opts.kbId && opts.dataSourceId) {
    try {
      const result = await bedrockAgent.send(
        new StartIngestionJobCommand({
          knowledgeBaseId: opts.kbId,
          dataSourceId: opts.dataSourceId,
          description: `PACE evaluation ${opts.evaluationId}`,
        }),
      );
      ingestionJobId = result.ingestionJob?.ingestionJobId ?? null;
      logger.info('Started KB ingestion job', { ingestionJobId });
    } catch (err) {
      logger.error('Failed to start KB ingestion job', { error: err });
    }
  } else {
    logger.warn('KB_ID/VALIDATED_DATA_SOURCE_ID not set, skipping KB sync');
  }

  return { s3Key, ingestionJobId };
}
