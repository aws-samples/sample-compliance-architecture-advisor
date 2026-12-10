# FORGE: Four AI Steps, Four Guardrails

```mermaid
flowchart LR
  classDef human fill:#0b1120,stroke:#38bdf8,stroke-width:2px,color:#e6f2ff
  classDef ai fill:#1e293b,stroke:#f59e0b,stroke-width:2px,color:#fff7ed
  classDef det fill:#111827,stroke:#94a3b8,stroke-width:2px,color:#f1f5f9

  H1["<b>HUMANS</b><br/>Upload the frameworks<br/>CMMC, FedRAMP, ITAR<br/><br/>The AI never<br/>writes a control"]:::human
  A1["<b>AI 1: Index</b><br/><br/>Risk: misses the<br/>governing control<br/><br/>Guard: must answer<br/>UNVERIFIED, not guess"]:::ai
  A2["<b>AI 2: Compliance verdict</b><br/><br/>Risk: invents a<br/>control number<br/><br/>Guard: citation is a<br/>REQUIRED field. Uncited<br/>findings are rejected"]:::ai
  D1["<b>CODE</b><br/>Validate + publish<br/><br/>Guard: names the<br/>architect and date<br/>on every assessment"]:::det
  A3["<b>AI 3: Architecture + cost</b><br/><br/>Risk: unapproved service,<br/>invented price<br/><br/>Guard: output checked<br/>against approved list<br/>by code, not by prompt"]:::ai
  A4["<b>AI 4: CFN template</b><br/><br/>Risk: plausible but<br/>invalid YAML<br/><br/>Guard: rejected unless<br/>it parses. FORGE never<br/>deploys it"]:::ai
  H2["<b>HUMAN</b><br/>Reviews and authorizes<br/><br/>Every claim shows<br/>its citation"]:::human

  H1 --> A1 --> A2 --> D1 --> A3 --> A4 --> H2
```

**Amber = AI generates. Blue = human decides. Grey = deterministic code.**

## What an executive needs to know

- **The AI never supplies the truth, only the mapping.** Humans upload the frameworks. The
  model's job is to connect a service to controls that already exist, and to cite them.
- **Citation is enforced by schema, not by politeness.** An uncited finding fails validation
  and is never saved. This is one of the main anti-hallucination controls.
- **Prompts are backed by code.** "Only recommend approved services" is an instruction *and*
  a programmatic check on the output. Instructions alone are not a control.
- **Failures are loud.** Bad schema, truncated output, or a blocked prompt surfaces as a
  failed run. The system prefers no answer to a confident wrong one.
- **Everything is attributable.** Each assessment carries the architect's name, the date,
  and the policy documents used. Auditable by a human reviewer.
- **We recommend; a human authorizes.** No template is deployed by FORGE.

## Where we are honest

- **Guardrails are in monitor mode today.** Prompt-attack and PII detection report but do
  not block. One config flip to enforce, staged so a first deploy cannot break a live
  evaluation.
- **Two machine checks run but are not yet on screen.** Unapproved-service and grounding
  scores are recorded, not displayed. Small fix, high value.
- **No approval gate before AI output becomes reference data.** Adding one is the top
  production item.

**Bottom line:** four AI steps, each with a named failure mode and a control that catches
it. Three fixes take this from demo-grade to production-grade.
