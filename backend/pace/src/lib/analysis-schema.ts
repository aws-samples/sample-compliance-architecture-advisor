/**
 * Zod schemas for validating Bedrock analysis output.
 *
 * The evaluation model uses a per-framework compliance matrix:
 * each gap carries the framework it violates, whether it's mitigatable
 * via configuration (yellow) or a hard stop (red), and a remediation
 * snippet if mitigatable. The top-level `frameworkVerdicts` array
 * produces the traffic-light summary the UI renders.
 */

import { z } from 'zod';

/**
 * Per-gap remediation: a working AWS code snippet that fixes the gap.
 */
export const GapRemediationSchema = z.object({
  type: z.enum(['SCP', 'IAM', 'CloudFormation', 'Config Rule', 'Runtime', 'Other']),
  summary: z.string().min(1),
  code: z.string().min(1),
});

/**
 * The STABLE disposition-state codes (see the fuller doc comment further down,
 * beside `dispositionRequiresJustification`). Hoisted here so `GapFindingSchema`
 * can carry an optional, display-only `disposition` projection.
 */
export const DISPOSITION_STATE_VALUES = [
  'open',
  'not_applicable',
  'risk_accepted',
  'compensating_control',
  'dismissed',
] as const;

export const DispositionStateSchema = z.enum(DISPOSITION_STATE_VALUES);

export type DispositionState = z.infer<typeof DispositionStateSchema>;

/**
 * The human DISPOSITION annotation carried on a published RESULTS gap
 * (pace-review-and-adjudication). A DISPLAY-ONLY projection of the stored
 * `DispositionSchema` onto the gap the Results page reads, so the Compliance
 * Matrix can show e.g. a risk-accepted CRITICAL hard-stop with its human
 * decision instead of the finding silently vanishing.
 *
 * It is a strict SUBSET of the stored disposition — only the fields the matrix
 * needs to render the chip and hover. Authority and expiry are present when
 * state is `risk_accepted`. It is NEVER produced by the model and is NEVER
 * part of an assessment-phase output; it is attached ONLY by the approval
 * write-back. Optional at the gap level, so a legacy or assessment-phase gap
 * without it is unaffected.
 */
export const GapDispositionSchema = z.object({
  state: DispositionStateSchema,
  justification: z.string().max(4000).optional(),
  decidedBy: z.string().optional(),
  decidedAt: z.string().optional(),
  authorityRef: z.string().max(500).optional(),
  expiry: z.string().max(35).optional(),
});

export type GapDisposition = z.infer<typeof GapDispositionSchema>;

/**
 * Gap finding schema — each gap is scoped to a specific framework
 * and classified as mitigatable (config change) or a hard stop.
 */
export const GapFindingSchema = z.object({
  dimension: z.string().min(1),
  finding: z.string().min(10),
  policyCitation: z.string().min(1),
  framework: z.string().min(1),
  severity: z.enum(['critical', 'high', 'medium', 'low']),
  isMitigatable: z.boolean(),
  hardStopReason: z.string().optional(),
  remediation: GapRemediationSchema.optional(),
  // Stable, deterministic finding identity (pace-review-and-adjudication
  // task 3, Req 3.1/3.2). OPTIONAL on purpose: the AI output never supplies
  // it, so leaving it optional keeps a raw model result a valid gap. The id
  // is derived SERVER-SIDE from the finding's own fields (framework +
  // policyCitation + dimension) via `deriveFindingId` in `finding-id.ts` and
  // stamped by `attachFindingIds` — a model-supplied id is never trusted.
  // Dispositions (task 5) and re-evaluation re-attach (task 12) key on this,
  // not on array position.
  findingId: z.string().min(1).optional(),
  // DISPLAY-ONLY human disposition, attached ONLY by the approval write-back
  // so the published Results-page Compliance Matrix can show the reviewer's
  // decision on each gap, including a counted risk-accepted hard stop. Never
  // supplied by the model; optional so an assessment-phase or legacy gap is
  // unaffected. The assessment-gap schema omits it (below), so it never leaks
  // into the pre-review surface.
  disposition: GapDispositionSchema.optional(),
});

/**
 * Strength finding schema — also scoped to a framework.
 */
export const StrengthFindingSchema = z.object({
  dimension: z.string().min(1),
  finding: z.string().min(10),
  policyCitation: z.string().min(1),
  framework: z.string().optional(),
});

/**
 * Per-framework verdict (the traffic-light row in the matrix).
 */
export const FrameworkVerdictSchema = z.object({
  framework: z.string().min(1),
  verdict: z.enum(['approved', 'conditionally_approved', 'not_approved']),
  gapCount: z.number(),
  mitigatableCount: z.number(),
  hardStopCount: z.number(),
  summary: z.string(),
});

/**
 * Cost optimization recommendation schema
 */
export const CostOptimizationSchema = z.object({
  recommendation: z.string().min(10),
  estimatedSavings: z.string().min(1),
  implementationComplexity: z.enum(['low', 'medium', 'high']),
});

/**
 * ROI analysis schema - business case metrics
 */
export const ROIAnalysisSchema = z.object({
  remediationCost: z.string(),
  riskReduction: z.string(),
  productivityGains: z.string(),
  timeToValue: z.string(),
});

/**
 * Framework overlap schema - multi-framework implementation opportunities
 */
export const FrameworkOverlapSchema = z.object({
  requirement: z.string(),
  frameworks: z.array(z.string()).min(2),
  sharedImplementation: z.string().min(10),
});

/**
 * Remediation step schema - actionable implementation steps
 */
export const RemediationStepSchema = z.object({
  step: z.number(),
  action: z.string().min(10),
  priority: z.enum(['immediate', 'short-term', 'long-term']),
  estimatedEffort: z.string(),
});

/**
 * Complete analysis output schema.
 * frameworkVerdicts is the traffic-light summary; gaps/strengths carry
 * the per-framework detail.
 *
 * NOTE (pace-review-and-adjudication task 1.1 — assess/remediate split):
 * `gaps[].remediation` and the top-level `remediationSteps` are now the
 * product of the *remediation phase* (phase 2), not the *assessment
 * phase* (phase 1). They are therefore OPTIONAL on this shared type so
 * that a phase-1 assessment output (which omits them entirely) is a
 * valid `AnalysisOutput`, while phase-2 output (and any historical
 * full-analysis record still persisted with them) also remains valid.
 * The assessment phase validates against `AssessmentOutputSchema` below,
 * which forbids remediation outright; this full schema is the superset
 * used by the persistence/publish path that must tolerate both shapes.
 */
export const AnalysisOutputSchema = z.object({
  frameworkVerdicts: z.array(FrameworkVerdictSchema),
  gaps: z.array(GapFindingSchema),
  strengths: z.array(StrengthFindingSchema),
  costOptimizations: z.array(CostOptimizationSchema),
  roiAnalysis: ROIAnalysisSchema,
  frameworkOverlap: z.array(FrameworkOverlapSchema),
  remediationSteps: z.array(RemediationStepSchema).optional(),
});

export type AnalysisOutput = z.infer<typeof AnalysisOutputSchema>;

/**
 * Assessment-phase gap: identical to a gap finding but WITHOUT any
 * remediation snippet. Per-gap remediation is generated only in the
 * remediation phase (phase 2), for gaps that survive human review as
 * `open`. Cite-or-fail is preserved: `policyCitation` stays required
 * and non-empty, and the gap classification fields
 * (`isMitigatable`/`hardStopReason`) are unchanged.
 */
export const AssessmentGapSchema = GapFindingSchema.omit({
  remediation: true,
  // `disposition` is a publish-time write-back annotation, never part of the
  // assessment-phase output the model produces — omit it here too.
  disposition: true,
});

export type AssessmentGap = z.infer<typeof AssessmentGapSchema>;

/**
 * Assessment-phase (phase 1) output schema.
 *
 * The assessment phase emits framework verdicts, gaps (without
 * remediation), and strengths — plus the cross-cutting outputs that
 * describe the findings rather than the fixes: cost optimizations, ROI
 * analysis, and framework overlap (Requirement 1.4). It MUST NOT carry
 * per-gap remediation snippets or the prioritized `remediationSteps`
 * plan (Requirement 1.1); those move to the remediation phase.
 */
export const AssessmentOutputSchema = z.object({
  frameworkVerdicts: z.array(FrameworkVerdictSchema),
  gaps: z.array(AssessmentGapSchema),
  strengths: z.array(StrengthFindingSchema),
  costOptimizations: z.array(CostOptimizationSchema),
  roiAnalysis: ROIAnalysisSchema,
  frameworkOverlap: z.array(FrameworkOverlapSchema),
});

export type AssessmentOutput = z.infer<typeof AssessmentOutputSchema>;

/**
 * A single remediated gap in the remediation phase (phase 2) result.
 *
 * The remediation phase (pace-review-and-adjudication task 1.2, Req 1.3)
 * takes the set of gaps a human left `open` and, for each, returns a
 * working `remediation` snippet. The gap is echoed back with its
 * identifying fields so a caller can bind the snippet to the right
 * finding — cite-or-fail is preserved: `policyCitation` stays required
 * and non-empty on every remediated gap, so an uncited gap cannot be
 * remediated-and-persisted.
 *
 * `findingId` is OPTIONAL here: stable deterministic finding identity
 * lands in task 3. Until then callers match on the identifying tuple
 * (framework + policyCitation + dimension); once ids exist the model
 * can echo the id straight through.
 */
export const RemediatedGapSchema = z.object({
  findingId: z.string().min(1).optional(),
  dimension: z.string().min(1),
  finding: z.string().min(10),
  policyCitation: z.string().min(1),
  framework: z.string().min(1),
  severity: z.enum(['critical', 'high', 'medium', 'low']),
  isMitigatable: z.boolean(),
  hardStopReason: z.string().optional(),
  remediation: GapRemediationSchema,
});

export type RemediatedGap = z.infer<typeof RemediatedGapSchema>;

/**
 * Remediation-phase (phase 2) output schema.
 *
 * This is the result of the SECOND Bedrock call: given the set of
 * `open` gaps that survived human review, it produces a `remediation`
 * object per gap (reusing `GapRemediationSchema`) plus the prioritized
 * `remediationSteps` plan (reusing `RemediationStepSchema`) — exactly
 * the two things task 1.1 removed from the assessment phase.
 *
 * Both `gaps` and `remediationSteps` are required: the remediation
 * phase's whole job is to produce fixes, so an output that carries no
 * remediation content is a failed run, not a valid empty result. The
 * "never persist an unvalidated/partial result" rule is enforced by the
 * shared structured-invoke machinery validating against this schema.
 */
export const RemediationOutputSchema = z.object({
  gaps: z.array(RemediatedGapSchema),
  remediationSteps: z.array(RemediationStepSchema),
});

export type RemediationOutput = z.infer<typeof RemediationOutputSchema>;

export const AnalysisRequestSchema = z.object({
  serviceName: z.string().min(1).max(100),
  evaluationId: z.string().uuid().optional(),
});

export type AnalysisRequest = z.infer<typeof AnalysisRequestSchema>;

// ---------------------------------------------------------------------
// Per-finding disposition record
// (pace-review-and-adjudication task 5.1, Requirements 3.3 / 7.2 / 7.3)
// ---------------------------------------------------------------------

/**
 * The STORED disposition state of a finding.
 *
 * These codes are the STABLE contract that the audit trail, the
 * adjusted-verdict computation (task 6), and the published validated-service
 * document all key off of — never the UI button labels. The UI labels
 * (Confirm / Accept Risk / Not Applicable / Covered Elsewhere / Reject) map
 * onto these codes as presentation only (task 9); renaming a label must
 * NEVER change a stored code, so this enum is the source of truth:
 *
 *   - `open`                 — the finding is valid and COUNTS toward its
 *                              framework's adjusted verdict (UI: "Confirm").
 *   - `not_applicable`       — valid in general but does not apply here;
 *                              excluded from the verdict, stays visible.
 *   - `risk_accepted`        — knowingly accepted without a fix; remains
 *                              counted because the requirement is unmet.
 *                              The authority and expiry stay visible.
 *   - `compensating_control` — addressed by a control elsewhere; excluded
 *                              from the verdict, stays visible.
 *   - `dismissed`            — not a real finding (hallucinated/duplicate);
 *                              removed from the set (the AI original remains
 *                              in the immutable snapshot).
 *
 * `open` and `risk_accepted` count toward the verdict. Not-applicable,
 * compensated, and dismissed findings are excluded.
 *
 * (The `DISPOSITION_STATE_VALUES` / `DispositionStateSchema` / `DispositionState`
 * declarations live earlier in this file — hoisted above `GapFindingSchema` so
 * a gap can carry an optional display-only `disposition` — see `GapDispositionSchema`.)
 */

/**
 * Pure predicate: does this disposition state REQUIRE a justification?
 *
 * "justification is required (non-empty) when state != open" — `open` needs
 * no justification; every other stored state does. Exported and pure so the
 * action layer (tasks 5.2 / 5.3) reuses the SAME rule it is validated by
 * here, rather than re-deriving "which states need a reason" independently.
 */
export function dispositionRequiresJustification(
  state: DispositionState
): boolean {
  return state !== 'open';
}

/**
 * Accepted risk records the decision to tolerate an unmet requirement; it does
 * not make that requirement compliant. Open and risk-accepted findings both
 * remain in verdict math. Only N/A, compensated, or dismissed findings drop.
 */
export function dispositionCountsTowardVerdict(
  state: DispositionState
): boolean {
  return state === 'open' || state === 'risk_accepted';
}

const RISK_EXPIRY_PATTERN =
  /^(\d{4})-(\d{2})-(\d{2})(?:T(\d{2}):(\d{2}):(\d{2})(?:\.\d{3})?Z)?$/;

/**
 * Validate the accepted-risk expiry contract without applying the current
 * clock. Historical records must remain readable after they expire; the HTTP
 * action and approval gate separately require the date to still be future.
 */
export function isValidRiskAcceptanceExpiry(value: string): boolean {
  const match = RISK_EXPIRY_PATTERN.exec(value);
  if (!match) return false;

  const [, yearText, monthText, dayText, hourText, minuteText, secondText] = match;
  const year = Number(yearText);
  const month = Number(monthText);
  const day = Number(dayText);
  const date = new Date(Date.UTC(year, month - 1, day));
  if (
    date.getUTCFullYear() !== year ||
    date.getUTCMonth() !== month - 1 ||
    date.getUTCDate() !== day
  ) {
    return false;
  }

  if (hourText === undefined) return true;
  return (
    Number(hourText) <= 23 &&
    Number(minuteText) <= 59 &&
    Number(secondText) <= 59
  );
}

export function isFutureRiskAcceptanceExpiry(
  value: string,
  now = Date.now()
): boolean {
  return isValidRiskAcceptanceExpiry(value) && Date.parse(value) > now;
}

/**
 * The per-finding disposition RECORD.
 *
 * One of these is stored per adjudicated finding under the owning evaluation
 * (`SK: DISPOSITION#{findingId}` — see `dynamo-client.ts`). It captures the
 * reviewer's final decision on a finding, the justification and authority
 * behind it, and the original (AI) value preserved for diffing (Req 7.2 /
 * 7.3). This schema is the shape the DynamoDB access layer validates against
 * before any write.
 *
 * Fields:
 *   - `state`             — required; one of the STABLE disposition codes.
 *   - `justification`     — required (non-empty) UNLESS state is `open`; see
 *                           the `.superRefine` below. The action layer
 *                           (5.2/5.3) enforces this on write via the same
 *                           schema; `open` legitimately carries none.
 *   - `originalValue`     — the finding's original (AI) content, preserved so
 *                           an edit can be diffed against the snapshot (task
 *                           5.2 sets it). Kept flexible (a stored copy of the
 *                           original finding fields) — a passthrough object.
 *   - `authorityRef`      — the approving authority or decision reference for
 *                           `risk_accepted`. Required for accepted risk.
 *   - `expiry`            — ISO date or UTC timestamp for a time-boxed
 *                           `risk_accepted` decision. Required for accepted
 *                           risk; the action endpoint requires it to be future.
 *   - `decidedBy`         — the adjudicator identity. TRUST NOTE: this is set
 *                           SERVER-SIDE by the action layer (tasks 5.2+/7)
 *                           from the VERIFIED JWT claims — a client-supplied
 *                           actor is NEVER trusted. The record merely carries
 *                           the field; it does not establish the trust.
 *   - `decidedAt`         — ISO-8601 timestamp of the decision.
 *   - `followUp`          — flag-for-follow-up; defaults to `false`. While
 *                           `true` it blocks approval (task 5.4 sets it; task
 *                           7 enforces the block).
 *   - `editedFromOriginal`— whether the finding was edited; defaults to
 *                           `false` (task 5.2 sets it).
 *
 * NOTE: this task (5.1) builds the RECORD and its refinement only. The
 * ACTIONS that populate it — accept/edit/dismiss (5.2), not_applicable/
 * risk_accepted/compensating_control (5.3), flag (5.4) — are the next
 * sub-tasks and CALL this schema; they are not implemented here.
 */
export const DispositionSchema = z
  .object({
    state: DispositionStateSchema,
    justification: z.string().max(4000).optional(),
    // The original (AI) finding content, preserved for diffing. Flexible on
    // purpose — a stored copy of the original finding fields is fine.
    originalValue: z.record(z.string(), z.unknown()).optional(),
    authorityRef: z.string().max(500).optional(),
    expiry: z.string().max(35).optional(),
    // Set server-side from verified JWT claims by the action layer — never
    // trusted from a client-supplied value.
    decidedBy: z.string().min(1),
    decidedAt: z.string().min(1),
    followUp: z.boolean().default(false),
    editedFromOriginal: z.boolean().default(false),
  })
  .superRefine((disposition, ctx) => {
    // "justification is required (non-empty) when state != open." `open`
    // needs no justification; every other stored state does. Encoded here so
    // the action layer (5.2/5.3) reuses this exact rule on write.
    if (
      dispositionRequiresJustification(disposition.state) &&
      (disposition.justification === undefined ||
        disposition.justification.trim().length === 0)
    ) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        path: ['justification'],
        message: `justification is required when state is '${disposition.state}' (only 'open' may omit it)`,
      });
    }
    if (disposition.state === 'risk_accepted') {
      if (!disposition.authorityRef?.trim()) {
        ctx.addIssue({
          code: z.ZodIssueCode.custom,
          path: ['authorityRef'],
          message: 'authorityRef is required when risk is accepted',
        });
      }
      if (
        !disposition.expiry ||
        !isValidRiskAcceptanceExpiry(disposition.expiry)
      ) {
        ctx.addIssue({
          code: z.ZodIssueCode.custom,
          path: ['expiry'],
          message: 'a valid ISO date or UTC timestamp is required when risk is accepted',
        });
      }
    }
  });

export type Disposition = z.infer<typeof DispositionSchema>;
