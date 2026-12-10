# PACE vs ArchitectIQ: Where the Line Is

Two products, one platform. **PACE evaluates services. ArchitectIQ evaluates workloads.**
They touch at exactly one place: an S3 prefix.

```mermaid
flowchart TB
  classDef pace fill:#1e293b,stroke:#f59e0b,stroke-width:2px,color:#fff7ed
  classDef bridge fill:#111827,stroke:#94a3b8,stroke-width:2px,color:#f1f5f9
  classDef iq fill:#0b2540,stroke:#38bdf8,stroke-width:2px,color:#e6f2ff
  classDef human fill:#000000,stroke:#e5e7eb,stroke-width:1px,color:#ffffff

  subgraph PACE["PACE - INTERNAL - answers: is this SERVICE usable?"]
    direction TB
    P0["Architect at /evaluate<br/>Cognito group: forge-pace-admin"]:::human
    P1["1. Upload frameworks<br/>NO AI"]:::pace
    P2["2. AI: Claude Sonnet 4.6<br/>Converse, direct invoke<br/>verdict per framework"]:::pace
    P3["3. Validate + publish<br/>NO AI - Zod schema gate"]:::pace
    P0 --> P1 --> P2 --> P3
  end

  subgraph BRIDGE["SHARED PLATFORM - the only coupling"]
    direction TB
    B1["S3 policy bucket<br/>validated-services/SLUG.md<br/>PACE writes, only the KB reads"]:::bridge
    B2["4. AI: Titan Embeddings V2<br/>chunk, embed, index<br/>OpenSearch Serverless"]:::bridge
    B1 --> B2
  end

  subgraph IQ["ARCHITECTIQ - CUSTOMER-FACING - answers: does this WORKLOAD fit?"]
    direction TB
    A0["Customer at /architect<br/>Cognito group: forge-customer"]:::human
    A1["5. Describe workload<br/>NO AI"]:::iq
    A2["6. AI: Bedrock Agent + RAG<br/>architecture, compliance,<br/>diagram, cost"]:::iq
    A3["7. Post-checks<br/>NO AI - approved list,<br/>grounding, cost parse"]:::iq
    A4["8. AI: Claude<br/>CloudFormation template"]:::iq
    A5["9. Human authorizes<br/>NO AI"]:::human
    A0 --> A1 --> A2 --> A3 --> A4 --> A5
  end

  P3 -->|"writes + triggers ingestion"| B1
  B2 -->|"retrieved at query time"| A2

  style PACE fill:#0f172a,stroke:#f59e0b,stroke-width:4px,color:#fff7ed
  style BRIDGE fill:#0a0f1a,stroke:#94a3b8,stroke-width:4px,color:#f1f5f9
  style IQ fill:#071a2b,stroke:#38bdf8,stroke-width:4px,color:#e6f2ff
```

**Amber border = PACE. Grey border = shared platform. Blue border = ArchitectIQ.**
The only arrow crossing a border is the S3 write and the retrieval that follows it.

---

## Who owns what

| | **PACE** | **ArchitectIQ** |
|---|---|---|
| **Question answered** | Is this AWS *service* usable under our frameworks? | Does this customer *workload* fit within approved services? |
| **Audience** | Internal architects | Customers |
| **UI** | `/evaluate/*` - React 19, Vite, Tailwind | `/architect/*` - React, Vite |
| **Auth group** | `forge-pace-admin` (runner) / `forge-pace-reviewer` (adjudication and approval) | `forge-customer` (customers) / `forge-internal` (internal architects) |
| **Lambda runtime** | TypeScript, Node 22 | Python 3.12 |
| **AI pattern** | Bedrock **Converse API**, direct invoke, full policy text in-request | Bedrock **Agent + RAG**, retrieval from the knowledge base |
| **Output gate** | **Zod schema** - rejects uncited or malformed findings | **Code post-checks** - approved-services cross-check, grounding score, cost parser |
| **CFN stack** | `ForgePaceAPI` | `ForgeArchitectAPI` |
| **DynamoDB keys** | `EVALUATION#`, `POLICY#`, `AUDIT#` | `REQ#` |
| **Produces** | Validated service assessments | Architectures, cost estimates, CFN templates |

**Shared platform** (`ForgeShared`, `ForgeKnowledgeBase`, `ForgeFrontend`): Cognito user pool,
the DynamoDB table, S3 buckets, the Bedrock Guardrail, the knowledge base and OpenSearch
Serverless collection, CloudFront, and one HTTP API that routes `/api/pace/*` and
`/api/architect/*` by path.

---

## The boundary, precisely

- **PACE writes, and triggers.** `publishValidatedService` puts `validated-services/{slug}.md`
  and calls `StartIngestionJob`. PACE does not know ArchitectIQ exists.
- **The knowledge base transforms.** Shared infrastructure chunks, embeds, and indexes.
  Neither product owns this step.
- **ArchitectIQ only reads, and only through retrieval.** Its agent gets vectors back from
  OpenSearch. It never calls a PACE API, never reads PACE's DynamoDB records, and never
  writes to `validated-services/`.
- **The contract is a markdown file**, not an API. Either side can be rewritten as long as
  that file keeps its frontmatter (`service`, `status`, `frameworks`, `evaluated_by`,
  `evaluated_date`).

## Two caveats worth knowing

1. **The data-layer border is softer than the logical one.** `requests_table` is an alias for
   the same single DynamoDB table (`infra/stacks/shared.py:299`), and both execution roles are
   granted table-wide access. PACE and ArchitectIQ records are separated by key prefix and
   convention, not by IAM. Fine for a single-tenant customer deployment; worth tightening
   before anything multi-tenant.
2. **The handoff has no approval gate.** A finished PACE evaluation crosses the border and
   becomes ArchitectIQ's reference data automatically. Adding approve-before-publish is the
   top production hardening item.

Both caveats are addressed by the forward-looking `.kiro/specs/pace-review-and-adjudication/`
spec, which also records what that iteration deliberately leaves out (see its **Requirement 12
— Non-goals** and the design's **Known Limitations & Trade-offs**): **reviewer notification and
assignment are deferred** (adjudication is open to anyone in the reviewer/approver group, with
routing to follow once the gate is proven), and **tenancy stays as-is** — shared-workspace
visibility with shared-table, prefix-only isolation. Note that adjudication data (justifications,
authority references, accepted-risk memos) *raises the stakes on that tenancy*, so tightening it
should be revisited before any multi-tenant use rather than treated as already solved.
