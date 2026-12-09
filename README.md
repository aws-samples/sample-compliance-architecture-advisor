![FORGE Banner](forge.png)

> 📖 **This is the public deployment guide.** FORGE is a Cognito-only sample that you deploy into your own AWS account.

---

## Executive Summary

**F**ramework-**O**ptimized **R**eference **G**eneration **E**ngine turns compliance evaluation from a weeks-long manual bottleneck into an AI-accelerated capability, then feeds that validated compliance intelligence directly into customer-facing architecture recommendations. FORGE consists of two components: **PACE** and **ArchitectIQ**. Internal architects use PACE to evaluate any AWS service against every applicable compliance framework at once; customers use ArchitectIQ to describe a workload in plain language and receive a compliant architecture - pre-validated against those same frameworks, with a diagram and a deployable CloudFormation template.

FORGE runs serverless inside the customer's own AWS account, so sensitive compliance documentation never leaves their environment.

> **Important:** FORGE produces AI-generated educational reference material. Its assessments, remediation suggestions, cost estimates, and CloudFormation templates are not authoritative compliance determinations or legal advice. A qualified reviewer must verify every output and security-test generated infrastructure before deployment.

## Problem Statement

Determining whether an AWS service satisfies FedRAMP, CMMC, ITAR, NIST 800-171, and DFARS takes weeks of manual analyst review per service. It's repeated service by service, then re-done as frameworks and services evolve, and the output ends up in someone's head or a stale wiki.

Meanwhile the customers who clear this hurdle still don't know *which* services to use for their actual workloads, or how to configure them compliantly. When they ask "what should I use to build X?", the answer is only as good as what the responder happens to remember about the compliance posture - with no guarantee it reflects what was actually validated.

The consequences are not hypothetical: recommending a non-compliant configuration creates legal, financial, and clearance risk; over-restricting out of caution stalls the customer and wastes approved capability; and either way, guidance drifts away from the frameworks it was based on.

**FORGE's premise:** the compliance verdict and the architecture recommendation should be *the same source of truth*. PACE produces the verdict; ArchitectIQ retrieves it. There is no second copy to drift.

## Solution Architecture

```mermaid
graph TB
    subgraph Browser["Browser — one CloudFront distribution"]
        PaceUI["PACE UI /evaluate/<br/>internal architects"]
        ArchUI["ArchitectIQ UI /architect/<br/>customers"]
    end

    subgraph API["HTTP API — Cognito JWT authorizer"]
        PaceAPI["/api/pace/*<br/>TypeScript Lambdas"]
        ArchAPI["/api/architect/*<br/>Python Lambdas"]
    end

    subgraph AI["Amazon Bedrock — Claude Sonnet 4.6"]
        Converse["Converse API<br/>(PACE evaluation)"]
        Agent["Bedrock Agent + RAG<br/>(ArchitectIQ)"]
        Guard["Bedrock Guardrail"]
    end

    subgraph Data["Shared data layer"]
        DDB[(DynamoDB<br/>single-table)]
        S3P[(S3 policy bucket)]
        KB[(Bedrock KB /<br/>OpenSearch Serverless)]
    end

    PaceUI --> PaceAPI
    ArchUI --> ArchAPI
    PaceAPI --> Converse
    ArchAPI --> Agent
    Converse --> Guard
    Agent --> Guard

    PaceAPI -->|"validated-services/{slug}.md"| S3P
    S3P -->|StartIngestionJob| KB
    KB -->|RAG retrieval| Agent

    PaceAPI --> DDB
    ArchAPI --> DDB

    style S3P fill:#f5b400,color:#0b1f3a
    style KB fill:#f5b400,color:#0b1f3a
```

PACE writes each validated assessment to S3, which re-syncs the Bedrock Knowledge Base, which ArchitectIQ retrieves via RAG. Customer recommendations are therefore grounded in compliance work that actually happened, not in the model's general knowledge.

| Layer          | PACE                                                                        | ArchitectIQ            |
| -------------- | --------------------------------------------------------------------------- | ---------------------- |
| Lambda runtime | Node.js 22 + TypeScript (esbuild)                                           | Python 3.12            |
| AI             | Bedrock Converse API                                                        | Bedrock Agent + RAG KB |
| Frontend       | React 19 + Vite + Tailwind                                                  | React 18 + Vite        |
| Shared         | One Python CDK app, one Cognito pool, one DynamoDB table, one policy bucket |                        |

What each side produces:

- PACE → an AI-generated per-framework assessment containing cited gaps and strengths. A distinct reviewer adjudicates every finding, records justifications and risk decisions, and approves the result. Only then does PACE generate remediation snippets for confirmed open findings, publish the adjusted posture, and make it eligible for ArchitectIQ grounding. The immutable original, adjusted result, and audit trail remain available for export.

**Accepted risk remains noncompliant.** `Accept Risk` records an authorized, time-boxed decision to tolerate an unmet requirement; it requires a justification, authority reference, and future expiry. The finding remains in verdict math and in the published gap set. A mitigatable accepted risk stays conditionally approved, and an accepted non-mitigatable high or critical finding stays not approved. PACE does not generate remediation for an accepted-risk finding because the reviewer explicitly chose to tolerate rather than remediate it.
- ArchitectIQ → a compliant architecture with per-service compliance context, architecture diagram, cost estimates (optionally reflecting the customer's real Savings Plans via Cost Explorer), and one-click CloudFormation. Exports to PDF.

The public sample uses the supplied Cognito-only `sandbox` configuration. It creates no VPC, directory, or external identity-provider dependency.

## Implementation Guide

**Prerequisites:** a fresh AWS account or an account without existing `Forge*` stacks; AWS credentials authorized to bootstrap and deploy CDK; Node.js 22; Python 3.12; AWS CDK 2.x (`npm i -g aws-cdk`); and Bedrock model access for `us.anthropic.claude-sonnet-4-6` in the deployment Region.

```bash
# 1. Create the Python environment used by the CDK app.
python3 -m venv .venv
source .venv/bin/activate
python3 -m pip install -r infra/requirements.txt

# 2. Confirm the account and Region before creating resources.
export AWS_REGION=us-east-1 AWS_DEFAULT_REGION=us-east-1
aws sts get-caller-identity
ACCOUNT_ID=$(aws sts get-caller-identity --query Account --output text)

# 3. Bootstrap CDK. Do not ignore a bootstrap failure.
cdk bootstrap "aws://${ACCOUNT_ID}/${AWS_REGION}"

# 4. Deploy the five application stacks and both web applications.
scripts/deploy.sh sandbox

# 5. Register the included fictional policy fixtures for a live evaluation.
scripts/seed-pace-policies.sh
```

The `sandbox` configuration uses Cognito users and creates no VPC or Active Directory dependency. It leaves `knowledge_base: false`, so it does not create the OpenSearch Serverless vector-store floor. ArchitectIQ deploys in an ungrounded mode until an operator deliberately enables the Knowledge Base. Follow [the Cognito runner/reviewer setup](docs/AUTH.md#cognito-clean-account-setup) before running an evaluation.

For an unattended in-account build, `scripts/install-sandbox.sh` deploys the `ForgeInstaller` CodeBuild workflow. Run it without `--seed` for an empty installation, or with `--seed` only when you explicitly want the fictional demonstration dataset.

## ROI Framework

The core value driver is analyst time reclaimed on a task that repeats indefinitely - every service against every framework, re-run as both evolve.

| Activity                                   | Before FORGE                              | With FORGE                                              | Impact                                             |
| ------------------------------------------ | ----------------------------------------- | ------------------------------------------------------- | -------------------------------------------------- |
| Evaluate one service, all frameworks       | Weeks of manual analyst review            | Minutes                                                 | **Order-of-magnitude cycle-time reduction**        |
| Re-evaluate after a framework update       | Repeat the full manual review             | Re-run the evaluation                                   | **Continuous compliance instead of point-in-time** |
| Produce a customer architecture            | Manual design + compliance back-and-forth | Generated, pre-validated, with CFN                      | **Fewer review cycles, less rework**               |
| Implement a control shared by 3 frameworks | Often built three times                   | `frameworkOverlap` identifies one shared implementation | **Deduplicated remediation effort**                |

**Value drivers beyond raw speed:**

1. **Risk reduction.** Recommendations are grounded in validated assessments rather than recall, and gaps arrive classified as *mitigatable* vs. *hard stop* so teams stop treating fixable configuration issues as blockers.
2. **Scarce expertise, leveraged.** Senior compliance architects are constrained. PACE automates the process and ArchitectIQ serves the findings to every customer conversation thereafter.
3. **A built-in business case.** Every evaluation emits ROI analysis (remediation cost, risk reduction, productivity gains, time to value) and estimated savings/complexity, so a finding arrives ready for a budget owner, not just an engineer.
4. **Faster, safer cloud adoption.** The bottleneck moves off the critical path for regulated workloads.

**Operating cost depends on Region, enabled features, and usage.** The supplied `sandbox` configuration disables the Bedrock Knowledge Base and OpenSearch Serverless. Before enabling those features, review current regional pricing and create an AWS Budget. Treat generated cost estimates as unverified until a qualified reviewer validates them against current AWS pricing.

## Security & Compliance Considerations

The public candidate deploys the supplied Cognito-only configuration into the adopter's own AWS account. Policy documentation and compliance assessments remain in that account. The candidate has no shared multi-tenant store or third-party endpoint.

Additionally:

- Bedrock Guardrails with content and sensitive-information filters, applied to both PACE and ArchitectIQ, plus a grounding check on ArchitectIQ responses.
- RAG grounding in validated assessments, with anything ungroundable marked **`UNVERIFIED`** rather than asserted.
- Zod schema validation on model output - a malformed response fails loudly instead of persisting silently.
- Per-framework verdicts rather than one collapsed score, so "approved under FedRAMP High, conditionally approved under CMMC L3" stays expressible.
- Human in the loop - PACE is a tool for architects, not a replacement for them; assessments are reviewed before they become the grounding corpus.

Application security:

- Server-side RBAC on the API: API Gateway validates Cognito JWTs, and Lambda handlers enforce runner/reviewer actions from verified group claims
- Separate `forge-pace-admin` runner and `forge-pace-reviewer` adjudicator roles, including a runner-cannot-self-approve gate
- Transactional dispositions, review-state changes, and immutable audit events with optimistic concurrency
- Cognito JWT authentication with administrator-created users; tokens are not persisted to localStorage
- LLM-generated Mermaid SVG is sanitized, closing a stored-XSS path from untrusted workload descriptions
- WAF rate limiting on the CloudFront distribution
- CORS pinned to the distribution origin
- Encryption at rest (S3, DynamoDB, OpenSearch) and TLS in transit throughout
- Retained stateful resources with deletion protection in production configs
- Audit trail in DynamoDB (who evaluated what, and when)

### Security validation

The release-validation commands below run against the checked-out candidate. They do not modify deployed resources. Install the optional CDK review dependency, then synthesize with `CDK_NAG=1` to enable the `AwsSolutionsChecks` pack. The command writes an explicit confirmation and the number of documented suppressions before synthesizing the five stacks.

```bash
python3 -m pip install -r infra/requirements-dev.txt
cd infra
CDK_NAG=1 cdk synth --context config=sandbox
```

The documented cdk-nag suppressions are in `infra/app.py`. Each suppression names the AwsSolutions rule and explains why the sandbox sample defers that production control. A successful command with no cdk-nag findings means every enabled AwsSolutions rule either passed or has a documented suppression.

## Demo

**Recorded walkthrough:** *link to be added.*

### PACE - compliance evaluation

![PACE dashboard](docs/screenshots/PACE-dash.png)The PACE workspace rolls up every validated service by verdict and lists the pre-loaded defense frameworks (CMMC 2.0, DFARS 252.204-7012, NIST SP 800-171, ITAR, FedRAMP High) that evaluations run against.

![PACE evaluation results](docs/screenshots/PACE-eval.png)An evaluation of AWS S3 breaks down per framework - here CMMC Level 3 gaps tagged by severity and mitigability, each with a policy citation and an expandable remediation, alongside the strengths S3 already satisfies.

### ArchitectIQ - architecture advisory

![ArchitectIQ workload submission](docs/screenshots/ArchitectIQ-workload.png)A customer describes a regulated workload in plain language and submits it for analysis.

![ArchitectIQ architecture output](docs/screenshots/ArchitectIQ-eval.png)ArchitectIQ returns the generated architecture diagram with tabs for the written description, CFN parameters, compliance check, and cost estimate, plus one-click CloudFormation generation.

To stand up your own instance, follow the [Implementation Guide](#implementation-guide) above.

---

**Policy Pioneers** · Hackathon 2026  
Ryan Robb · Joseph DiMaggio · Tanya Pal · Cenk Kavcar
