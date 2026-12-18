# FORGE Public Release Candidate Threat Model

## Scope

This threat model covers the Cognito-only FORGE public release candidate. FORGE is deployed into the adopter's own AWS account. The candidate includes PACE, which evaluates an AWS service against policy documents, and ArchitectIQ, which generates architecture guidance. When the optional Knowledge Base is enabled, ArchitectIQ grounds that guidance in human-approved PACE output.

The candidate does not include LDAP, Active Directory, IAM Identity Center federation, local backups, customer data, generated deployment output, or internal operating material. Cognito is the only supported authentication provider, and `auth.provider` defaults to `cognito`.

## Trust boundaries and data

| Boundary | Data crossing it | Main risk | Mitigation |
|---|---|---|---|
| Browser to API Gateway | Cognito JWT and request data | Unauthorized or cross-role access | API Gateway validates JWTs. Lambda handlers enforce verified Cognito group claims for every privileged action. UI role checks are presentation only. |
| Runner to reviewer workflow | Findings, dispositions, approval request | A runner self-approves or alters a terminal review | Separate runner and reviewer groups are enforced server-side. The runner cannot approve the evaluation they started. Terminal review records reject mutations. |
| Application to Bedrock | Service names, policy text, workload descriptions, reviewer-approved remediation inputs | Prompt injection, malformed model output, misleading recommendations | Untrusted data is fenced and treated as data. Model responses are schema-validated. Reviewers approve findings before publication. The ArchitectIQ prompt tells the model to mark claims it cannot ground as `UNVERIFIED`, which is an instruction, not a check. |
| Application to DynamoDB and S3 | Policy documents, findings, audit records, generated templates | Unauthorized read/write, history tampering, path traversal | IAM policies scope application access. Upload keys use server-generated UUIDs. PACE application code writes snapshots and audit events as append-only items, but IAM does not enforce this because the PACE writer roles have table-wide `dynamodb:UpdateItem`. Stateful data is encrypted at rest and TLS is used in transit. |
| Generated CloudFormation to adopter account | AI-generated infrastructure template | Unsafe infrastructure deployment | Generated templates must parse as JSON and are rejected when they contain wildcard IAM permissions, public storage or databases, or unrestricted ingress. Adopters must review and test generated templates before deployment. |
| PACE publication to ArchitectIQ grounding | Human-approved service assessment | Raw or unreviewed output becomes architecture grounding | Publication occurs only after reviewer approval. Open findings and accepted-risk findings remain visible as unmet requirements. Accepted risk requires a justification, authority reference, and future expiry. |

## Threats and mitigations

### Authentication and authorization

A forged, expired, or role-inappropriate JWT could be used to call an API. API Gateway validates the Cognito JWT, and handlers independently enforce action-level group membership from verified claims. The public sample supports only administrator-created Cognito users. It fails closed when required claims are absent.

### Human-review integrity

A user could attempt to approve their own evaluation, overwrite another reviewer's work, or alter a published record. FORGE separates the runner and reviewer roles, prevents self-approval, uses transactional review mutations with optimistic concurrency, and records an audit trail. The export contains the evaluation runner, assessment lifecycle, reviewer, approver, original AI snapshot, final dispositions, and raw and adjusted verdicts.

### Audit trail integrity

The append-only behavior of the audit trail is enforced by application code, not by IAM. PACE writes each audit event and the original AI snapshot with a conditional put that cannot overwrite an existing item, and the shared PACE DynamoDB write path refuses any update or delete of those items. The PACE writer roles still have `dynamodb:UpdateItem` on the whole table, and the evaluation-delete role has `dynamodb:DeleteItem` on it, so code that runs with those roles and bypasses the shared write path could change or remove audit items. The sample keeps no write-protected copy of the trail. The stronger controls it has are the reviewer's audit-trail export, which an adopter can archive outside FORGE, and DynamoDB point-in-time recovery, which `data_protection.enabled` turns on. Adopters who need tamper-resistant records must add their own controls.

### Prompt injection and untrusted content

Policy documents, workload descriptions, and reviewer-edited content can contain hostile instructions. FORGE encloses untrusted content in explicit data boundaries and directs the model to treat it as data. It validates structured outputs before persistence. This reduces but does not eliminate model risk, so all generated compliance and architecture guidance remains advisory and requires qualified human review.

### Generated infrastructure

A model-generated template might request unsafe permissions or public resources. FORGE requires valid JSON CloudFormation and rejects wildcard IAM, public storage and databases, and unrestricted ingress before storing or presenting the template. This is a preventative gate, not a substitute for the adopter's deployment review.

### Cross-site scripting

Model-generated Mermaid SVG is rendered with strict Mermaid settings and DOMPurify sanitization. The design-only interactive prototype was removed from this candidate. Browser tokens are stored in `sessionStorage`, not `localStorage`, and access and refresh tokens are not persisted.

### Publication and compliance semantics

An accepted risk could be mistaken for compliance. FORGE keeps accepted-risk findings in verdict calculations and published gaps, identifies the decision authority and expiry, and does not generate remediation for them. Only verified compensating controls and truly out-of-scope findings are excluded from the compliance verdict.

### Direct API access bypasses the CloudFront WAF

Both HTTP APIs have public `execute-api` endpoints. A caller who learns an endpoint URL can skip CloudFront, so the CloudFront WAF rate limit does not apply to those calls. HTTP APIs cannot take a regional WAF web ACL, and CloudFront needs the endpoint as its origin. The compensating control is stage-level throttling on both APIs plus the Cognito JWT authorizer on data routes. Throttling is aggregate for the stage and is not per client IP, so one caller can consume the whole allowance. Access logs for both APIs are on by default so direct calls are visible. The unauthenticated routes are the PACE health route, the PACE configuration route, and `/auth/login`. This is an accepted risk for an evaluation sample. Adopters who need a WAF in front of the APIs should move to a REST API or an architecture that fronts the APIs with a regional WAF.

### Installer role with effective administrator rights

The `ForgeInstaller` CodeBuild role assumes the CDK bootstrap roles for the default qualifier (deploy, file-publishing, image-publishing, lookup), and the bootstrap CloudFormation execution role carries administrator permissions by default. The installer therefore has effective administrator rights for the life of the stack. The trust policy is limited to the CodeBuild service in the same account. Mitigations are a custom bootstrap execution policy or deleting the `ForgeInstaller` stack after install. This is an accepted risk for the in-account installer and is stated in the README.

### Insecure direct object reference on ArchitectIQ requests

A user could request another user's ArchitectIQ architecture by guessing a request ID. The read handlers compare the caller's username with the stored owner and return `404` to non-owners. Only `forge-internal` can read other users' requests. `forge-pace-admin` was removed from the ArchitectIQ admin group set, so PACE runners cannot read customer requests.

### Shared PACE read workspace

PACE read routes accept any authenticated user in the pool, including ArchitectIQ customers. Customers can read PACE policy lists, framework lists, evaluation lists and results. This is an accepted design for a single-tenant deployment and is documented in `docs/AUTH.md`. Adopters who host untrusted users in the same pool must add group checks or separate pools.

### Model-generated remediation and templates

Generated remediation snippets and CloudFormation templates can contain unsafe content. Both paths screen common high-risk patterns, including wildcard privileges, public storage or databases, and unrestricted ingress. The CloudFormation template validator is stricter: it also rejects wildcard principals nested in IAM principal objects and any false, incomplete, or unverifiable S3 `PublicAccessBlockConfiguration`. The remediation-snippet screen analyzes both structured and text snippets and does not claim to be identical to the template validator. A snippet that fails its screen is replaced with a note, and remaining snippets carry an "AI-generated, not reviewed" label. These checks are pattern-based and can miss unsafe constructs, so they do not replace human review.

### Policy upload key trust

The `create-policy` handler receives an `s3Key` from the caller. The key must match `policies/user-uploaded/{caller}/{uuid}.(md|txt)`, which ties the object to the authenticated caller and the server-issued upload URL. Keys outside that pattern are rejected, so a runner cannot register an arbitrary object in the policy bucket as a policy.

### Guardrails off by default

The Bedrock guardrail is optional. The `sandbox` and `example-own-account` configurations create none, and `sandbox-hardened.yaml` creates one in monitor mode. An enabled guardrail runs in monitor mode, where its filters take no action and nothing is blocked or anonymized. Enforce mode applies only when an operator sets `bedrock.guardrail_mode: "enforce"` and redeploys. Even then it blocks only PACE's Bedrock calls: ArchitectIQ records the guardrail result with the request and does not block or change the recommendation. Prompt-injection defenses in the default deployment are the data fencing, schema validation, and human review described above, not a guardrail.

### Login group seeding

`/auth/login` can add a user to Cognito groups from the `auth.email_group_map` setting. The map is deployment configuration controlled by the operator, and the sample leaves it empty. The handler first authenticates the username and password with Cognito. Groups are added only after that password authentication succeeds: if the user lacks a mapped group, the handler adds it and then authenticates again so the reissued tokens carry the new groups. A wrong password or an unknown user returns `401` and changes no groups. A failed group assignment fails the login. An operator who sets the map should treat it as a standing grant for the listed usernames, because every successful sign-in restores the mapped groups, including groups an administrator removed.

## Residual risks and adopter responsibilities

- FORGE produces educational reference material, not authoritative compliance determinations or legal advice.
- Model output, remediation suggestions, pricing estimates, and generated CloudFormation require independent review and testing before production use.
- The adopter owns AWS account security, identity administration, network configuration, policy-document accuracy, data classification, budgets, and legal or regulatory determinations.
- The default `sandbox` deployment starts empty. The included policy fixtures are fictional and load only when an operator explicitly runs the seed command.
- This repository is sample code for evaluation. Do not use it in production without your own security review, testing, and hardening.
- Multi-factor authentication and Cognito advanced security are not enabled. Enable them for any real deployment.
- The sample defaults do not enable the `data_protection` controls (point-in-time recovery, access logging, customer-managed keys). Enable them or add equivalent controls.
- The optional Knowledge Base feature can add Amazon Bedrock and OpenSearch Serverless cost. Adopters must review regional availability, pricing, and service quotas before enabling it.
