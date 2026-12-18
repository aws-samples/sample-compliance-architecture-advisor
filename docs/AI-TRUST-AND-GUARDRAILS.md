# FORGE: Where AI Is Used, How It Can Be Wrong, What Stops It

**Executive brief.** FORGE uses generative AI at five points in the pipeline. At every
one of those points the model can be confidently wrong. This document names each AI
step, the specific failure mode, and the specific control that catches it, plus the
controls we have not turned on yet.

**The one-sentence version:** the AI never supplies the ground truth. Humans upload the
compliance frameworks, the AI is *required by schema* to cite them, and deterministic
code rejects output that fails validation and flags any service that is not on the
approved list.

---

## The AI trust chain

```mermaid
flowchart TB
  classDef human fill:#0b1120,stroke:#38bdf8,stroke-width:2px,color:#e6f2ff
  classDef ai fill:#1e293b,stroke:#f59e0b,stroke-width:2px,color:#fff7ed
  classDef det fill:#111827,stroke:#94a3b8,stroke-width:2px,color:#f1f5f9
  classDef risk fill:#3f1010,stroke:#ef4444,color:#ffe4e6
  classDef guard fill:#052e16,stroke:#22c55e,color:#dcfce7

  S1["STEP 1: Policy intake<br/>HUMAN, no AI<br/>Architect uploads CMMC, FedRAMP,<br/>ITAR, approved services, pricing"]:::human
  R1["Risk: no AI risk. Risk is a<br/>stale or wrong source document."]:::risk
  G1["Guardrails: uploaded docs are the ONLY ground<br/>truth. Registry + audit trail per doc.<br/>Evaluation hard-fails if zero docs load."]:::guard

  S2["STEP 2: Index for retrieval<br/>AI: Titan Text Embeddings V2<br/>Chunk and vectorize policies<br/>into OpenSearch Serverless"]:::ai
  R2["Risk: retrieval miss. The governing<br/>control is not returned, so the model<br/>answers without it."]:::risk
  G2["Guardrails: 5 separately scoped corpora.<br/>Agent must answer UNVERIFIED when a requirement<br/>is not in the KB. Data-source wiring pinned<br/>by an infrastructure test."]:::guard

  S3["STEP 3: PACE compliance evaluation<br/>AI: Claude Sonnet 4.6, Converse API<br/>Full policy text passed in-request<br/>Temperature 0.3"]:::ai
  R3["Risk: fabricated control IDs, wrong<br/>verdict, truncated output, prompt<br/>injection from an uploaded document."]:::risk
  G3["Guardrails: cite-or-fail prompt rule + citation is a<br/>required schema field. Zod validation with 3 re-prompts.<br/>Truncation retried, partial output never saved.<br/>Untrusted docs fenced and sanitized, regression-tested.<br/>Optional Bedrock Guardrail: off by default, monitor-only<br/>when enabled, blocks only in explicit enforce mode."]:::guard

  S4["STEP 4: Review, remediate, publish<br/>HUMAN approval, then AI: Claude Sonnet 4.6<br/>Reviewer approves, then fixes are generated<br/>for confirmed findings, assessment to S3"]:::ai
  R4["Risk: unreviewed AI output becomes<br/>the ground truth that later<br/>customer answers cite. Generated<br/>fixes get no second human review."]:::risk
  G4["Guardrails: publication happens only after a distinct<br/>reviewer approves. Fixes are generated after approval,<br/>deny-list screened, and labeled not reviewed.<br/>Every published assessment carries provenance and<br/>an audit trail. Idempotency guards block conflicting versions."]:::guard

  S5["STEP 5: ArchitectIQ recommendation<br/>AI: Bedrock Agent + RAG<br/>Retrieves frameworks, approved services,<br/>PACE assessments, pricing"]:::ai
  R5["Risk: recommends an unapproved service,<br/>invents pricing, cites a control that<br/>does not exist, follows instructions<br/>hidden in customer input."]:::risk
  G5["Guardrails: approved-services-only + cite-every-claim<br/>instruction, PLUS a programmatic cross-check of<br/>recommended services against the approved catalog.<br/>Customer input fenced. Cost totals parsed, not trusted.<br/>Optional guardrail check, off by default, records its result only."]:::guard

  S6["STEP 6: CloudFormation generation<br/>AI: Claude Sonnet 4.6<br/>Turns the generated architecture<br/>into a draft template for review"]:::ai
  R6["Risk: plausible but invalid YAML,<br/>truncated template, resources the<br/>architecture never specified."]:::risk
  G6["Guardrails: truncation rejected outright. Output must<br/>begin with AWSTemplateFormatVersion or it fails.<br/>Template is a download for human review.<br/>FORGE never deploys it."]:::guard

  S7["STEP 7: Human decision<br/>HUMAN, no AI<br/>Architect or customer reviews<br/>citations, then acts"]:::human
  G7["Guardrails: every PACE finding renders with its required<br/>policy citation on screen and in the exported PDF.<br/>ArchitectIQ citations come from the model and need checking.<br/>Audit log is queryable. Evaluations can be deleted and re-run.<br/>FORGE recommends, a human authorizes."]:::guard

  S1 --> S2 --> S3 --> S4 --> S5 --> S6 --> S7
  S1 -.- R1
  S1 -.- G1
  S2 -.- R2
  S2 -.- G2
  S3 -.- R3
  S3 -.- G3
  S4 -.- R4
  S4 -.- G4
  S5 -.- R5
  S5 -.- G5
  S6 -.- R6
  S6 -.- G6
  S7 -.- G7
```

Amber = the only places a model generates content. Blue = human. Grey = deterministic
code. Red = failure mode. Green = control.

---

## Step detail

### Step 1: Policy intake (no AI)

A human uploads the frameworks; the AI never authors a control. Docs land in S3, are
registered in DynamoDB, and PACE reads only registered docs. Malformed or empty docs are
skipped and logged; if nothing loads the evaluation **fails** rather than running on
partial policy. Residual risk here is document governance, not AI.

### Step 2: Retrieval indexing (AI: embeddings)

Amazon Titan Text Embeddings V2 vectorizes policy chunks into OpenSearch Serverless.

- **How it goes wrong:** embeddings are approximate. The governing control can miss the
  top results, and the model then answers from general knowledge.
- **Controls:** five separately scoped data sources so a query hits the right corpus; the
  agent is instructed to answer `UNVERIFIED` when a requirement is not in the knowledge
  base; the data-source wiring is pinned by an infrastructure test so a refactor cannot
  silently unhook a corpus.

### Step 3: PACE compliance evaluation (AI: Claude Sonnet 4.6)

The highest-stakes AI step: it produces the compliance verdicts.

- **How it goes wrong:** invented control numbers, a verdict that is too harsh or too
  lenient, output cut off mid-JSON, or a malicious uploaded policy document trying to
  redirect the model. This step produces findings only. Remediation code is generated
  later, after approval (Step 4).
- **Controls, in order of strength:**
  1. **Grounded by construction.** The full text of every loaded policy is in the request.
     The model analyzes documents in front of it, not training recall.
  2. **Cite-or-fail.** "Every gap MUST cite a real policy control number from the loaded
     documents. Never fabricate." Citation is a *required schema field*, so an uncited
     finding cannot be persisted.
  3. **Schema validation.** Every field is validated against a strict Zod schema. Invalid
     output triggers up to three re-prompts, then a hard failure. FORGE shows a failed
     evaluation rather than an unvalidated one.
  4. **Truncation detection.** Hitting the token ceiling doubles the budget and retries up
     to 64K. A partial analysis is never saved.
  5. **Prompt-injection fencing.** Uploaded text is wrapped in explicit data delimiters and
     any text forging those delimiters is stripped. The system prompt is the only source of
     instructions. Covered by a dedicated regression test.
  6. **Optional Bedrock Guardrail.** It is off by default. When an operator enables it,
     it starts in monitor mode: its HIGH-strength prompt-attack, harmful-content, and PII
     filters take no action, so nothing is blocked or anonymized. It blocks or anonymizes
     only after an operator explicitly sets enforce mode. See
     [What is not turned on in the sample](#what-is-not-turned-on-in-the-sample).
  7. **Determinism.** Temperature 0.3, so repeat runs converge instead of drifting.
  8. **Conservative verdict ladder.** A red "not approved" requires a written reason why no
     configuration can fix it. Anything fixable is amber. That is why the demo board reads
     8 amber and 1 red: the design discourages both false greens and lazy reds. Suggested
     fixes for amber findings are generated only after a reviewer approves the evaluation.
  9. **Self-flagging.** Unsure of an API action name, the model marks the item `UNVERIFIED`
     rather than asserting it.

### Step 4: Review, remediate, publish (human approval, then AI: Claude Sonnet 4.6)

Deterministic code writes the schema-checked result to DynamoDB and leaves the evaluation
in `pending_review`. Nothing is published at this point. Publication is gated by human
review: a reviewer in the `forge-pace-reviewer` group must adjudicate every finding,
resolve follow-up flags, and approve the evaluation, and the approver cannot be the person
who ran it. Only after approval does the PACE approval worker ask the model for remediation
for the confirmed open findings, screen each generated snippet against a deny-list, render
the adjudicated markdown assessment to S3, and start knowledge-base ingestion when PACE has
the Knowledge Base IDs. If remediation fails, nothing is published. See
`backend/pace/src/lib/approval.ts`.

- **How it goes wrong:** generated remediation code can look right but be invalid or
  unsafe, and it is published without a second human review. Not every finding gets a
  generated fix: accepted-risk findings get none, a confirmed finding can be published
  without one, and a snippet that fails the deny-list is replaced with a note.
- **Controls:** the same schema validation, re-prompt, and truncation handling as Step 3,
  the deny-list screen, and an "AI-generated, not reviewed" label on generated fixes in the
  PACE UI, the PACE PDF, and the published assessment.
- Every published assessment carries provenance in its header: service, frameworks,
  **who** evaluated it, and **when**. Any downstream customer answer traces to a named
  architect and a date.
- An audit entry records which policy documents were used.
- At-least-once delivery guards prevent a retry from creating a second, conflicting
  assessment.

### Step 5: ArchitectIQ customer recommendation (AI: Bedrock Agent + RAG)

When the optional knowledge base is enabled, the agent retrieves from it, including the
reviewer-approved PACE assessments that have been synced, and produces an architecture, a
compliance table, a diagram, and a cost estimate.

- **How it goes wrong:** recommending a service the organization has not approved, quoting
  a price that is not in the pricing document, citing a control that does not exist, or
  following instructions hidden in the customer's own workload description.
- **Controls:**
  1. **Approved-services-only instruction** baked into the agent, **plus a programmatic
     cross-check** of recommended services against the approved-services document. Prose
     instructions are not trusted on their own.
  2. **Qualifier-sensitive matching.** "Amazon RDS Single-AZ" does not match approved
     "Amazon RDS", because the qualifier changes the compliance meaning.
  3. **Cite-every-claim and say-`UNVERIFIED`** for both compliance and pricing.
  4. **Customer input fenced and sanitized** the same way policy documents are, blocking
     "ignore previous instructions" style attacks.
  5. **Optional guardrail check on the output.** It is off by default. When the guardrail
     is enabled, ArchitectIQ passes the first 5,000 characters of the recommendation to
     `ApplyGuardrail` and stores the returned action and assessment count with the request.
     It does not block or change the recommendation in either mode. It also does not pass
     the retrieved sources or the query that a contextual grounding check needs, and FORGE
     stores no grounding score (see open items below).
  6. **Cost figures parsed, not trusted.** A dedicated parser distinguishes a genuine
     monthly total from a per-unit hourly rate, so the headline cost cannot be an hourly
     rate mislabeled as monthly.

### Step 6: CloudFormation generation (AI: Claude Sonnet 4.6)

- **How it goes wrong:** syntactically plausible but invalid YAML, a truncated template,
  or resources the reviewed architecture never called for.
- **Controls:** truncation is rejected outright; output not starting with
  `AWSTemplateFormatVersion` is rejected as not-a-template; the template must parse as JSON and is rejected when it
  contains wildcard IAM permissions, public storage or databases, or unrestricted ingress;
  the template is delivered as a **download for human review** and FORGE never deploys it; each generation writes its own
  S3 key so a retry cannot swap the bytes behind an already-issued link.

### Step 7: Human decision (no AI)

- Every PACE gap and strength renders with its required policy citation on screen and in
  the exported PDF, so a reviewer can check the AI against the source. ArchitectIQ is told
  to cite a policy for every compliance claim, but nothing enforces that, so check its
  citations against the source as well. The PACE and
  ArchitectIQ PDF exports carry an "AI-generated, review before use" notice in the footer
  of every page.
- The audit log is queryable. Evaluations can be deleted and re-run.
- **FORGE produces recommendations, not authorizations.** A human accepts the risk.

---

## Cross-cutting controls

| Control | Why an executive should care |
|---|---|
| Customer-deployed, single-tenant | Policy docs and workload descriptions never leave the customer's AWS account |
| Bedrock does not train on inputs | No customer compliance posture leaks into a shared model |
| Temperature 0.3 on every generation | The same service does not get a different verdict each run |
| Nothing unvalidated is persisted | Schema failure, truncation, or (in enforce mode) a PACE guardrail block surfaces as a visible failure, never a quiet wrong answer |
| Every PACE finding carries a citation | A human can audit the AI output instead of re-deriving the work |
| Full audit trail | Who evaluated what, against which policy docs, when |
| Deployment pattern | Cognito-only deployment into the adopter's AWS account |

---

## What is not turned on in the sample

1. **The Bedrock Guardrail is optional and off by default.** The shipped `sandbox`
   configuration sets `features.bedrock_guardrails: false`, so no guardrail resource exists.
   When you set it to `true`, the guardrail is created in monitor mode
   (`bedrock.guardrail_mode: "monitor"` is the default). In monitor mode the prompt-attack,
   harmful-content, and PII filters take no action, so nothing is blocked, masked, or
   anonymized. Amazon Bedrock reports what the filters detected in the guardrail trace or
   the `ApplyGuardrail` response. ArchitectIQ stores the guardrail action and assessment
   count with each request, and PACE does not request or store the trace. Enforce mode is
   never automatic. Setting `bedrock.guardrail_mode: "enforce"` and redeploying makes the
   filters block or anonymize on PACE's Bedrock calls. ArchitectIQ still only records the
   result.
2. **No contextual grounding check runs against the retrieved sources.** FORGE attaches the
   contextual grounding and relevance filters to the guardrail only in enforce mode. Even
   then, ArchitectIQ's `ApplyGuardrail` call sends only the recommendation text. Amazon
   Bedrock needs a grounding source, a query, and the content to guard to run a
   [contextual grounding check](https://docs.aws.amazon.com/bedrock/latest/userguide/guardrails-contextual-grounding-check.html),
   and FORGE stores no grounding score. The grounding defense today is prompt-level plus
   the programmatic approved-services cross-check, not a numeric grounding threshold.
3. **The unapproved-service flag and the optional guardrail result are computed, stored,
   and returned by the API but not yet rendered in the UI.** The machine check runs and
   lands in the record. It does not yet raise a visible banner for the customer.
4. **Reviewer notification and assignment are not implemented.** Any member of the
   `forge-pace-reviewer` group can adjudicate any evaluation.
5. **Two verdict rules coexist.** The on-screen verdict uses the mitigatable-versus-hard-stop
   ladder; the published knowledge-base document derives status from gap severity. They can
   disagree.
6. **No continuous accuracy harness.** There is unit and regression coverage for the
   guardrail plumbing, but no labeled golden set scoring hallucination rate per release.

This repository is sample code for evaluation. It is not for production use without your own
security review, testing, and hardening.

---

## Talking points

- **AI is used at five points, and we can name all five:** embedding, compliance
  evaluation, remediation after approval, architecture recommendation, and template
  generation. The optional guardrail adds model-based filters only when an operator turns
  it on. Everything else in the pipeline is deterministic code or a human.
- **The AI never supplies the ground truth.** Humans upload the frameworks. The model maps
  a service to controls that already exist, and cites them.
- **Citation is a schema requirement, not a request.** An uncited finding fails validation
  and is not persisted. That is one of the main anti-hallucination controls here.
- **Prose instructions are backed by code.** "Only recommend approved services" is an
  instruction to the model **and** a programmatic cross-check on its output, because
  instructions alone are not a control.
- **Failures are loud, not silent.** Schema failure, truncation, and, in enforce mode, PACE
  guardrail blocks all surface as a failed run. The system prefers "no answer" to "a
  plausible wrong answer."
- **Output is a recommendation with a paper trail, not an authorization.** Every assessment
  names the architect and date; every template is a download for human review.
- **This is a sample for evaluation only.** Turning the guardrail on and switching it to
  enforce mode, passing retrieved sources to a grounding check, surfacing the
  unapproved-service flag in the UI, and adding your own accuracy testing are examples of
  work an adopter would need before considering production use.
