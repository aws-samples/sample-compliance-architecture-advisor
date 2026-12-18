![FORGE Banner](forge.png)

> 📖 **This is the public deployment guide.** FORGE is a Cognito-only sample that you deploy into your own AWS account.

> **Not for production use.** This is sample code for evaluation. Do not deploy it to production without your own security review, testing, and hardening. Security in AWS is a shared responsibility between AWS and you, as described in the [AWS shared responsibility model](https://aws.amazon.com/compliance/shared-responsibility-model/). You own the security of everything you deploy from this sample.

---

## Executive Summary

**F**ramework-**O**ptimized **R**eference **G**eneration **E**ngine turns compliance evaluation from a slow manual bottleneck into an AI-accelerated capability, then makes the reviewer-approved results available to customer-facing architecture recommendations. FORGE consists of two components: **PACE** and **ArchitectIQ**. Internal architects use PACE to evaluate any AWS service against every applicable compliance framework at once; customers use ArchitectIQ to describe a workload in plain language and receive a draft reference architecture with compliance considerations, a diagram, and a generated CloudFormation template, all to review before use. When the optional Knowledge Base is enabled, ArchitectIQ grounds the draft in those same frameworks and in the approved PACE assessments.

FORGE runs serverless inside the customer's own AWS account, so sensitive compliance documentation never leaves their environment.

> **Important:** FORGE produces AI-generated educational reference material. Its assessments, remediation suggestions, cost estimates, and CloudFormation templates are not authoritative compliance determinations or legal advice. A qualified reviewer must verify every output and security-test generated infrastructure before deployment.

## Problem Statement

Determining whether an AWS service satisfies FedRAMP, CMMC, ITAR, NIST 800-171, and DFARS takes substantial manual analyst review per service. It's repeated service by service, then re-done as frameworks and services evolve, and the output ends up in someone's head or a stale wiki.

Meanwhile the customers who clear this hurdle still don't know *which* services to use for their actual workloads, or how to configure them compliantly. When they ask "what should I use to build X?", the answer is only as good as what the responder happens to remember about the compliance posture - with no guarantee it reflects what was actually validated.

The consequences are not hypothetical: recommending a non-compliant configuration creates legal, financial, and clearance risk; over-restricting out of caution stalls the customer and wastes approved capability; and either way, guidance drifts away from the frameworks it was based on.

**FORGE's premise:** the compliance verdict and the architecture recommendation should be *the same source of truth*. PACE produces the verdict; ArchitectIQ retrieves it. There is no second copy to drift.

## Solution Architecture

```mermaid
graph TB
    subgraph Browser["Browser, one CloudFront distribution"]
        PaceUI["PACE UI /evaluate/<br/>internal architects"]
        ArchUI["ArchitectIQ UI /architect/<br/>customers"]
    end

    subgraph API["HTTP API, Cognito JWT authorizer"]
        PaceAPI["/api/pace/*<br/>TypeScript Lambdas"]
        ArchAPI["/api/architect/*<br/>Python Lambdas"]
    end

    subgraph AI["Amazon Bedrock, Claude Sonnet 4.6"]
        Converse["Converse API<br/>(PACE evaluation)"]
        Agent["Bedrock Agent + RAG<br/>(ArchitectIQ)"]
        Guard["Bedrock Guardrail<br/>(optional, off by default)"]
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
    Converse -.-> Guard
    ArchAPI -.-> Guard

    PaceAPI -->|"after reviewer approval:<br/>validated-services/{slug}.md"| S3P
    S3P -->|"StartIngestionJob (optional)"| KB
    KB -->|RAG retrieval| Agent

    PaceAPI --> DDB
    ArchAPI --> DDB

    style S3P fill:#f5b400,color:#0b1f3a
    style KB fill:#f5b400,color:#0b1f3a
```

After a reviewer approves an evaluation, PACE writes the adjudicated assessment to the `validated-services/` prefix in S3. When the optional Knowledge Base is enabled, that prefix is one of its data sources, and ArchitectIQ retrieves the synced assessments through RAG, so its recommendations draw on reviewed compliance work instead of the model's general knowledge. PACE starts the ingestion job itself only when it is deployed with the Knowledge Base and data-source IDs (the `kb_id` and `validated_data_source_id` CDK context values). Otherwise, sync the data source after each publication. In the default `sandbox` configuration the Knowledge Base is off, so ArchitectIQ is not grounded in PACE output.

| Layer          | PACE                                                                        | ArchitectIQ            |
| -------------- | --------------------------------------------------------------------------- | ---------------------- |
| Lambda runtime | Node.js 22 + TypeScript (esbuild)                                           | Python 3.12            |
| AI             | Bedrock Converse API                                                        | Bedrock Agent + RAG KB |
| Frontend       | React 19 + Vite + Tailwind                                                  | React 18 + Vite        |
| Shared         | One Python CDK app, one Cognito pool, one DynamoDB table, one policy bucket |                        |

What each side produces:

- PACE → an AI-generated per-framework assessment containing cited gaps and strengths. A distinct reviewer adjudicates every finding, records justifications and risk decisions, and approves the result. Only then does PACE generate remediation snippets for confirmed open findings, publish the adjusted posture, and make it eligible for ArchitectIQ grounding. Not every finding receives a snippet: a confirmed finding can be published without one, and a snippet that fails the deny-list screen is replaced with a note. The original AI snapshot, the adjusted result, and the audit trail remain available for export.

**Accepted risk remains noncompliant.** `Accept Risk` records an authorized, time-boxed decision to tolerate an unmet requirement; it requires a justification, authority reference, and future expiry. The finding remains in verdict math and in the published gap set. A mitigatable accepted risk stays conditionally approved, and an accepted non-mitigatable high or critical finding stays not approved. PACE does not generate remediation for an accepted-risk finding because the reviewer explicitly chose to tolerate rather than remediate it.
- ArchitectIQ → a reference architecture with per-service compliance considerations to review, architecture diagram, cost estimates (optionally reflecting the customer's real Savings Plans via Cost Explorer), and a generated draft CloudFormation template to review and test before deployment. Exports to PDF, with an "AI-generated, review before use" notice in the footer of every page.

The public sample uses the supplied Cognito-only `sandbox` configuration. It creates no VPC, directory, or external identity-provider dependency.

## Implementation Guide

> **Not for production use.** This sample is for evaluation. Do not deploy it to production without your own security review, testing, and hardening. See the [AWS shared responsibility model](https://aws.amazon.com/compliance/shared-responsibility-model/) and the [Security & Compliance Considerations](#security--compliance-considerations) below.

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
#    `sandbox` is the default configuration name.
scripts/deploy.sh sandbox

# 5. Register the included fictional policy fixtures for a live evaluation.
scripts/seed-pace-policies.sh
```

The `sandbox` configuration uses Cognito users and creates no VPC or Active Directory dependency. It leaves `knowledge_base: false`, so it does not create the OpenSearch Serverless vector-store floor. ArchitectIQ calls the configured Bedrock model directly in an ungrounded draft mode and marks policy, compliance, export-control, and pricing claims `UNVERIFIED`; it does not invoke a placeholder Agent. Enable the Knowledge Base when recommendations must retrieve the policy corpus. Follow [the Cognito runner/reviewer setup](docs/AUTH.md#cognito-clean-account-setup) before running an evaluation.

For an unattended in-account build, `scripts/install-sandbox.sh` deploys the `ForgeInstaller` CodeBuild workflow. Run it without `--seed` for an empty installation, or with `--seed` only when you explicitly want the fictional demonstration dataset.

**The installer role has effective administrator rights.** The CodeBuild role created by `ForgeInstaller` can assume the CDK bootstrap roles for the default qualifier (the deploy, file-publishing, image-publishing, and lookup roles). The CloudFormation execution role that those roles use carries administrator permissions in a default bootstrap, so the installer runs with effective administrator rights in the account even though its own policy names only the bootstrap roles. Read `infra/stacks/installer.py` before you run it. For any account you care about, either bootstrap CDK with a custom, narrower execution policy (`cdk bootstrap --cloudformation-execution-policies <policy-arn>`) or delete the `ForgeInstaller` stack after the install finishes. Deleting it removes the CodeBuild project and role and does not remove the FORGE application stacks.

## ROI Framework

The core value driver is analyst time reclaimed on a task that repeats indefinitely - every service against every framework, re-run as both evolve.

| Activity                                   | Before FORGE                              | With FORGE                                              | Impact                                             |
| ------------------------------------------ | ----------------------------------------- | ------------------------------------------------------- | -------------------------------------------------- |
| Evaluate one service, all frameworks       | Manual analyst review                     | Generated by the AI-assisted evaluation workflow        | **Shorter cycle time (not measured here)**         |
| Re-evaluate after a framework update       | Repeat the full manual review             | Re-run the evaluation                                   | **Continuous compliance instead of point-in-time** |
| Produce a customer architecture            | Manual design + compliance back-and-forth | Generated draft with CloudFormation, to review          | **Fewer review cycles, less rework (not measured here)** |
| Implement a control shared by 3 frameworks | Often built three times                   | `frameworkOverlap` identifies one shared implementation | **Deduplicated remediation effort**                |

**Value drivers beyond raw speed:**

1. **Risk reduction.** With the Knowledge Base enabled, recommendations are grounded in reviewer-approved assessments rather than recall, and gaps arrive classified as *mitigatable* vs. *hard stop* so teams stop treating fixable configuration issues as blockers.
2. **Scarce expertise, leveraged.** Senior compliance architects are constrained. PACE automates the process and ArchitectIQ serves the findings to every customer conversation thereafter.
3. **A built-in business case.** Every evaluation emits ROI analysis (remediation cost, risk reduction, productivity gains, time to value) and estimated savings/complexity, so a finding arrives ready for a budget owner, not just an engineer.
4. **Faster, safer cloud adoption.** The bottleneck moves off the critical path for regulated workloads.

**Operating cost depends on Region, enabled features, and usage.** The supplied `sandbox` configuration disables the Bedrock Knowledge Base and OpenSearch Serverless. Before enabling those features, review current regional pricing and create an AWS Budget. Treat generated cost estimates as unverified until a qualified reviewer validates them against current AWS pricing.

## Security & Compliance Considerations

The public candidate deploys the supplied Cognito-only configuration into the adopter's own AWS account. Policy documentation and compliance assessments remain in that account. The candidate has no shared multi-tenant store or third-party endpoint.

Additionally:

- Optional Bedrock Guardrails with content and sensitive-information filters. **Guardrails are off by default.** The shipped `sandbox` and `example-own-account` configurations set `features.bedrock_guardrails: false`, so no guardrail is created and none is applied. The `sandbox-hardened.yaml` example turns the guardrail on in monitor mode. When you set `features.bedrock_guardrails: true` and redeploy, `ForgeShared` creates one guardrail in **monitor mode**. PACE attaches it to its Bedrock calls, and ArchitectIQ checks each finished recommendation with it. In monitor mode the filters take no action, so nothing is blocked or anonymized. Enforce mode is never automatic: set `bedrock.guardrail_mode: "enforce"` in the deployment YAML and redeploy. In enforce mode, a content-filter or prompt-attack match blocks the PACE call and fails that evaluation or remediation run, the listed PII types are anonymized, and the guardrail adds contextual grounding and relevance filters (thresholds come from `bedrock.grounding_threshold` and `bedrock.relevance_threshold`). In either mode ArchitectIQ only records the guardrail result with the request. It does not block or change the recommendation, and it does not send the retrieved sources that a contextual grounding check needs. Test enforce mode against your own policy documents and workloads before you rely on it.
- With the optional Knowledge Base enabled, RAG grounding in reviewer-approved assessments. The ArchitectIQ prompt tells the model to mark anything it cannot ground as **`UNVERIFIED`** rather than assert it. That is an instruction to the model, not a check, so a reviewer still has to verify the output.
- Zod schema validation on model output - a malformed response fails loudly instead of persisting silently.
- Per-framework verdicts rather than one collapsed score, so "approved under FedRAMP High, conditionally approved under CMMC L3" stays expressible.
- Human in the loop - PACE is a tool for architects, not a replacement for them; assessments are reviewed before they become the grounding corpus.

Application security:

- Server-side RBAC on the API: API Gateway validates Cognito JWTs, and Lambda handlers enforce runner/reviewer actions from verified group claims
- Separate `forge-pace-admin` runner and `forge-pace-reviewer` adjudicator roles, including a runner-cannot-self-approve gate
- Transactional dispositions and review-state changes with optimistic concurrency
- Cognito JWT authentication with administrator-created users; tokens are not persisted to localStorage
- LLM-generated Mermaid SVG is sanitized, closing a stored-XSS path from untrusted workload descriptions
- WAF rate limiting on the CloudFront distribution (see the direct-endpoint note below)
- CORS: `frontend.allowed_origin` is empty in the shipped configurations. While it is empty, neither HTTP API has a CORS configuration, the PACE handlers return no CORS headers, and the ArchitectIQ handlers send an empty `Access-Control-Allow-Origin` value, so no cross-origin browser request is allowed. The browser applications call the APIs same-origin through CloudFront. There is no wildcard or `localhost` fallback. To allow one cross-origin caller, set `frontend.allowed_origin` to that exact origin, such as the CloudFront distribution URL without a trailing slash, and redeploy. Both APIs then allow only that origin.
- Encryption at rest (S3, DynamoDB, OpenSearch) and TLS in transit throughout
- Retained stateful resources with deletion protection in production configs
- Audit trail in DynamoDB (who evaluated what, and when). PACE application code writes audit events and the original AI snapshot as append-only items and refuses to update or delete them. IAM does not enforce this: the PACE writer roles have `dynamodb:UpdateItem` on the whole table, and the evaluation-delete role has `dynamodb:DeleteItem` on it. The sample keeps no write-protected copy of the trail. The stronger controls it has are the reviewer's audit-trail export, which you can archive outside FORGE, and DynamoDB point-in-time recovery, which `data_protection.enabled` turns on.

### API exposure and sign-in hardening

- **The HTTP APIs can be called directly.** Both APIs are Amazon API Gateway HTTP APIs with public `execute-api` endpoints. A caller who knows an endpoint URL can reach the API without going through CloudFront, so the CloudFront WAF web ACL does not cover those direct calls. HTTP APIs cannot take a regional WAF web ACL, and the CloudFront distribution needs the `execute-api` endpoint as its origin, so the endpoint cannot be hidden. The compensating control is stage-level throttling on both APIs, together with the Cognito JWT authorizer on every data route. By default each stage allows 100 requests per second with a burst of 200, and `POST /auth/login` on the ArchitectIQ API allows 5 requests per second with a burst of 10. You can change these values with the `api.throttling` keys in the deployment configuration. Throttling is aggregate for the stage and is not per client IP, so one caller can use the whole allowance. Both APIs also write access logs to CloudWatch by default (90 days of retention, `api.access_logging.enabled: false` turns this off).
- **Unauthenticated routes.** The PACE health route (`/api/pace/health`), the PACE configuration route (`/api/pace/config`), and the ArchitectIQ sign-in route (`/auth/login`) require no token. All other routes require a valid Cognito JWT.
- **MFA and advanced security are not enabled.** The sample user pool enforces neither multi-factor authentication nor Cognito advanced security features (the cdk-nag rules AwsSolutions-COG2 and COG8 are suppressed with a stated reason). Enable both, and set an organizational password policy, for any real deployment.

### Data protection controls

`infra/stacks/shared.py` reads an optional `data_protection` block from the deployment configuration:

```yaml
data_protection:
  enabled: true   # point-in-time recovery, versioning, TLS-only bucket policies, access logging
  cmk: true       # customer-managed KMS key (rotation on) for the table and buckets
```

`enabled` turns on DynamoDB point-in-time recovery and the bucket protections described in the stack code, including access logging to a dedicated log bucket. `cmk` creates a customer-managed KMS key with rotation and uses it for the table and buckets. **The sample defaults do not enable these controls.** The `sandbox` and `example-own-account` configurations leave `data_protection` unset, and `enabled` defaults to on only for configurations tagged `Environment: production`. For anything beyond evaluation, you must enable `data_protection` or add equivalent controls yourself. The file `infra/deployments/sandbox-hardened.yaml` is an example configuration with these controls turned on.

### Security validation

The release-validation commands below run against the checked-out candidate. They do not modify deployed resources. Install the optional CDK review dependency, then synthesize with `CDK_NAG=1` to enable the `AwsSolutionsChecks` pack. The command writes an explicit confirmation and the number of documented suppressions before synthesizing the five stacks.

```bash
python3 -m pip install -r infra/requirements-dev.txt
cd infra
CDK_NAG=1 cdk synth --context config=sandbox
```

The documented cdk-nag suppressions are in `infra/app.py`. Each suppression names the AwsSolutions rule and explains why the sandbox sample defers that production control. A successful command with no cdk-nag findings means every enabled AwsSolutions rule either passed or has a documented suppression.

## Clean up

Delete the stacks in the reverse of their dependency order. The order comes from `infra/app.py`: `ForgeShared` is the base, `ForgeKnowledgeBase` uses it, `ForgeArchitectAPI` uses both, `ForgePaceAPI` uses `ForgeShared`, and `ForgeFrontend` uses both APIs.

1. `ForgeFrontend` (CloudFront distribution, web ACL, frontend bucket).
2. `ForgeArchitectAPI` and `ForgePaceAPI` (HTTP APIs, Lambda functions, IAM roles). Delete these two in either order.
3. `ForgeKnowledgeBase` (Bedrock Knowledge Base and agent, and the OpenSearch Serverless collection when `features.knowledge_base` is true).
4. `ForgeShared` (Cognito user pool, DynamoDB table, policy bucket, CloudFormation-template bucket, access log bucket and KMS key when `data_protection` enables them, and the Bedrock guardrail when enabled).
5. `ForgeInstaller`, if you used the installer. You can delete it any time after the install completes.

From the `infra` directory, run `cdk destroy --all --context config=sandbox`, and then `cdk --app "python3 installer_app.py" destroy ForgeInstaller` if you used the installer. You can also delete the stacks in the CloudFormation console in the same order.

Check these items before and after deletion:

- **Buckets.** In `sandbox`, the stacks use a destroy removal policy with automatic object deletion, so the policy, template, and frontend buckets are emptied and deleted with their stacks. For a configuration tagged `Environment: production`, or with `retain_data: true`, the data buckets, access log bucket, DynamoDB table, Cognito user pool, and KMS key are **retained**. Empty and delete them yourself.
- **Knowledge Base and OpenSearch Serverless.** The collection incurs cost while it exists. Confirm in the console that the collection, its encryption, network, and data-access policies, and the Knowledge Base are gone. A vector index you created by hand is removed with the collection.
- **Cognito user pool.** Deleting the pool deletes all users and groups. Export anything you need first.
- **Bootstrap resources.** The CDK bootstrap stack (`CDKToolkit`) and its asset bucket are shared with other CDK apps in the account and Region. FORGE does not delete them.
- **Logs.** CloudWatch log groups and CodeBuild logs can outlive the stacks. Delete them if you do not need them.

## Demo

**Recorded walkthrough:** *link to be added.*

### PACE - compliance evaluation

![PACE dashboard](docs/screenshots/PACE-dash.png)The PACE workspace rolls up every evaluated service by verdict and lists the pre-loaded defense frameworks (CMMC 2.0, DFARS 252.204-7012, NIST SP 800-171, ITAR, FedRAMP High) that evaluations run against.

![PACE evaluation results](docs/screenshots/PACE-eval.png)An evaluation of AWS S3 breaks down per framework - here CMMC Level 3 gaps tagged by severity and mitigability, each with a policy citation and an expandable remediation, alongside the strengths S3 already satisfies.

### ArchitectIQ - architecture advisory

![ArchitectIQ workload submission](docs/screenshots/ArchitectIQ-workload.png)A customer describes a regulated workload in plain language and submits it for analysis.

![ArchitectIQ architecture output](docs/screenshots/ArchitectIQ-eval.png)ArchitectIQ returns the generated architecture diagram with tabs for the written description, CFN parameters, compliance check, and cost estimate, plus a button that generates a draft CloudFormation template to review and test before deployment.

To stand up your own instance, follow the [Implementation Guide](#implementation-guide) above.

---

**Policy Pioneers** · Hackathon 2026  
Ryan Robb · Joseph DiMaggio · Tanya Pal · Cenk Kavcar
