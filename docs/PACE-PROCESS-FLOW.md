# PACE Process Flow, End to End

A 200-level walkthrough of how a service moves through PACE: a user picks a
service, the AI assesses it (phase 1), a human reviewer dispositions the
findings and approves the evaluation (phase 2), with a full audit trail kept in
the database. Publication waits for that approval. Only after it does PACE
generate remediation, and only for confirmed findings; a confirmed finding can
still be published without a generated fix. Confirmed and accepted-risk
findings remain in the verdict and published service markdown.

## Flow

```mermaid
flowchart TB
    classDef stage fill:#1e293b,stroke:#f59e0b,stroke-width:2px,color:#fff7ed
    classDef human fill:#0f766e,stroke:#5eead4,stroke-width:2px,color:#f0fdfa
    classDef store fill:#111827,stroke:#64748b,stroke-width:1.5px,color:#e2e8f0
    classDef kb fill:#1e3a8a,stroke:#93c5fd,stroke-width:2px,color:#eff6ff
    classDef note fill:#422006,stroke:#fbbf24,stroke-width:1px,color:#fffbeb
    classDef roles fill:#0b3b2e,stroke:#5eead4,stroke-width:1px,color:#ecfdf5
    classDef plain fill:none,stroke:none,color:#e2e8f0

    U(["👤 Architect<br/>chooses a service to evaluate"]):::human
    P1["🤖 PHASE 1 · ASSESSMENT<br/>evaluates the service against all frameworks"]:::stage
    DB1[("Database<br/>phase-1 results stored")]:::store

    P2["🧑‍⚖️ PHASE 2 · REVIEW<br/>dispositions each phase-1 finding,<br/>then approves the evaluation"]:::human
    DB2[("Database<br/>dispositions + full audit trail")]:::store

    POST["⚙️ AFTER APPROVAL · REMEDIATE + PUBLISH<br/>AI remediation for confirmed findings, then<br/>OPEN + RISK_ACCEPTED items &rarr; service markdown"]:::stage
    MD[("Service markdown file<br/>validated-services/service.md")]:::store
    AIQ["🏛️ ArchitectIQ<br/>uses the service markdown as input"]:::kb

    U --> P1
    P1 --> DB1
    DB1 --> P2
    P2 --> DB2
    DB2 --> POST
    POST --> MD
    MD --> AIQ

    subgraph NOTE ["Phase 2 · dispositions"]
      direction TB
      NT["<table style='border-collapse:collapse;text-align:left'>
        <tr>
          <th style='padding:2px 8px;border-bottom:1px solid #fbbf24'>Disposition</th>
          <th style='padding:2px 8px;border-bottom:1px solid #fbbf24'>Meaning</th>
          <th style='padding:2px 8px;border-bottom:1px solid #fbbf24'>Verdict</th>
          <th style='padding:2px 8px;border-bottom:1px solid #fbbf24'>Service markdown</th>
        </tr>
        <tr><td style='padding:2px 8px'><b>Confirm</b> (open)</td><td style='padding:2px 8px'>valid, keep &amp; remediate</td><td style='padding:2px 8px'><b>INCLUDED</b></td><td style='padding:2px 8px'><b>Published</b></td></tr>
        <tr><td style='padding:2px 8px'><b>Not Applicable</b></td><td style='padding:2px 8px'>out of scope here</td><td style='padding:2px 8px'>Excluded</td><td style='padding:2px 8px'>Not included</td></tr>
        <tr><td style='padding:2px 8px'><b>Accept Risk</b></td><td style='padding:2px 8px'>authorized, time-boxed tolerance; requirement unmet</td><td style='padding:2px 8px'><b>INCLUDED</b></td><td style='padding:2px 8px'><b>Published without remediation</b></td></tr>
        <tr><td style='padding:2px 8px'><b>Covered Elsewhere</b></td><td style='padding:2px 8px'>compensating control</td><td style='padding:2px 8px'>Excluded</td><td style='padding:2px 8px'>Not included</td></tr>
        <tr><td style='padding:2px 8px'><b>Reject</b></td><td style='padding:2px 8px'>not real, removed from set</td><td style='padding:2px 8px'>Excluded</td><td style='padding:2px 8px'>Not included</td></tr>
      </table>"]:::plain
    end
    class NOTE note

    subgraph ROLES ["Actors / roles"]
      direction TB
      RT["<table style='border-collapse:collapse;text-align:left'>
        <tr>
          <th style='padding:2px 8px;border-bottom:1px solid #5eead4'>Actor</th>
          <th style='padding:2px 8px;border-bottom:1px solid #5eead4'>Role / group</th>
          <th style='padding:2px 8px;border-bottom:1px solid #5eead4'>Does what</th>
        </tr>
        <tr><td style='padding:2px 8px'>👤 <b>Architect</b></td><td style='padding:2px 8px'><code>forge-pace-admin</code></td><td style='padding:2px 8px'>chooses the service; runs the phase-1 evaluation</td></tr>
        <tr><td style='padding:2px 8px'>🤖 <b>AI model</b></td><td style='padding:2px 8px'>Bedrock (system)</td><td style='padding:2px 8px'>assesses (phase 1) and generates remediation (after approval)</td></tr>
        <tr><td style='padding:2px 8px'>🧑‍⚖️ <b>Reviewer</b></td><td style='padding:2px 8px'><code>forge-pace-reviewer</code></td><td style='padding:2px 8px'>dispositions findings &amp; approves · must differ from the runner (SoD)</td></tr>
        <tr><td style='padding:2px 8px'>⚙️ <b>System</b></td><td style='padding:2px 8px'>PACE publish worker</td><td style='padding:2px 8px'>after approval, requests remediation for open findings; publishes all counted unmet requirements</td></tr>
        <tr><td style='padding:2px 8px'>🏛️ <b>Customer</b></td><td style='padding:2px 8px'><code>forge-customer</code> (AIQ)</td><td style='padding:2px 8px'>consumes the service markdown via ArchitectIQ</td></tr>
      </table>"]:::plain
    end
    class ROLES roles

    P2 -.- NOTE
```

## Phase 2, disposition reference

Every phase-1 finding gets exactly one disposition during review. All five are
preserved with a full audit trail. **Confirm (`open`)** and **Accept Risk
(`risk_accepted`)** remain in verdict math and flow into the published service
markdown. Remediation is generated only after the reviewer approves the
evaluation, and only Confirm findings are sent for it. Not every Confirm finding
gets a generated fix: one can be published without a snippet, and a snippet that
fails the deny-list screen is replaced with a note. Accept Risk remains an
explicitly unmet requirement with no generated remediation.

| Disposition (button) | Stored as | What it means | Verdict | Service markdown |
|---|---|---|---|---|
| **Confirm** | `open` | The finding is valid, keep it open and remediate it | **Included** in verdict | **Published** to the service markdown |
| **Not Applicable** | `not_applicable` | Valid in general, but doesn't apply to this environment | Excluded from verdict | Not in the service markdown |
| **Accept Risk** | `risk_accepted` | Valid and knowingly tolerated under recorded authority until a future expiry | **Included** because the requirement remains unmet | **Published** as an accepted, unmet gap without generated remediation |
| **Covered Elsewhere** | `compensating_control` | Addressed by a compensating control elsewhere | Excluded from verdict | Not in the service markdown |
| **Reject** | `dismissed` | Not a real finding (hallucination or duplicate) | Excluded from verdict (removed from the set) | Not in the service markdown |

## The one-line takeaway

**Confirm** and **Accept Risk** remain in the compliance verdict, and both reach
the service markdown when the approved evaluation is published. Only Confirm
findings are sent for generated remediation. Accept Risk requires a
justification, authority reference, and future expiry, and remains visibly
noncompliant without generated remediation. Not Applicable, Covered Elsewhere,
and Reject are retained in review/audit evidence but excluded from grounding.
