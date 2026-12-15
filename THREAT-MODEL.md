# FORGE Public Release Candidate Threat Model

## Scope

This threat model covers the Cognito-only FORGE public release candidate. FORGE is deployed into the adopter's own AWS account. The candidate includes PACE, which evaluates an AWS service against policy documents, and ArchitectIQ, which generates architecture guidance grounded in human-approved PACE output.

The candidate does not include LDAP, Active Directory, IAM Identity Center federation, local backups, customer data, generated deployment output, or internal operating material. Cognito is the only supported authentication provider, and `auth.provider` defaults to `cognito`.

## Trust boundaries and data

| Boundary | Data crossing it | Main risk | Mitigation |
|---|---|---|---|
| Browser to API Gateway | Cognito JWT and request data | Unauthorized or cross-role access | API Gateway validates JWTs. Lambda handlers enforce verified Cognito group claims for every privileged action. UI role checks are presentation only. |
| Runner to reviewer workflow | Findings, dispositions, approval request | A runner self-approves or alters a terminal review | Separate runner and reviewer groups are enforced server-side. The runner cannot approve the evaluation they started. Terminal review records reject mutations. |
| Application to Bedrock | Service names, policy text, workload descriptions, reviewer-approved remediation inputs | Prompt injection, malformed model output, misleading recommendations | Untrusted data is fenced and treated as data. Model responses are schema-validated. Reviewers approve findings before publication. Generated architecture claims that cannot be grounded are marked `UNVERIFIED`. |
| Application to DynamoDB and S3 | Policy documents, findings, audit records, generated templates | Unauthorized read/write, history tampering, path traversal | IAM policies scope application access. Upload keys use server-generated UUIDs. Snapshots and audit events are append-only. Stateful data is encrypted at rest and TLS is used in transit. |
| Generated CloudFormation to adopter account | AI-generated infrastructure template | Unsafe infrastructure deployment | Generated templates must parse as JSON and are rejected when they contain wildcard IAM permissions, public storage or databases, or unrestricted ingress. Adopters must review and test generated templates before deployment. |
| PACE publication to ArchitectIQ grounding | Human-approved service assessment | Raw or unreviewed output becomes architecture grounding | Publication occurs only after reviewer approval. Open findings and accepted-risk findings remain visible as unmet requirements. Accepted risk requires a justification, authority reference, and future expiry. |

## Threats and mitigations

### Authentication and authorization

A forged, expired, or role-inappropriate JWT could be used to call an API. API Gateway validates the Cognito JWT, and handlers independently enforce action-level group membership from verified claims. The public sample supports only administrator-created Cognito users. It fails closed when required claims are absent.

### Human-review integrity

A user could attempt to approve their own evaluation, overwrite another reviewer's work, or alter a published record. FORGE separates the runner and reviewer roles, prevents self-approval, uses transactional review mutations with optimistic concurrency, and records an append-only audit trail. The export contains the evaluation runner, assessment lifecycle, reviewer, approver, immutable snapshot, final dispositions, and raw and adjusted verdicts.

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

The `ForgeInstaller` CodeBuild role assumes the CDK bootstrap roles for the default qualifier (deploy, file-publishing, lookup), and the bootstrap CloudFormation execution role carries administrator permissions by default. The installer therefore has effective administrator rights for the life of the stack. The trust policy is limited to the CodeBuild service in the same account. Mitigations are a custom bootstrap execution policy or deleting the `ForgeInstaller` stack after install. This is an accepted risk for the in-account installer and is stated in the README.

### Insecure direct object reference on ArchitectIQ requests

A user could request another user's ArchitectIQ architecture by guessing a request ID. The read handlers compare the caller's username with the stored owner and return `404` to non-owners. Only `forge-internal` can read other users' requests. `forge-pace-admin` was removed from the ArchitectIQ admin group set, so PACE runners cannot read customer requests.

### Shared PACE read workspace

PACE read routes accept any authenticated user in the pool, including ArchitectIQ customers. Customers can read PACE policy lists, framework lists, evaluation lists and results. This is an accepted design for a single-tenant deployment and is documented in `docs/AUTH.md`. Adopters who host untrusted users in the same pool must add group checks or separate pools.

### Model-generated remediation and templates

Generated remediation snippets and CloudFormation templates can contain unsafe content. The same deny-list checks that apply to `generate_cfn` (wildcard IAM, public storage or databases, unrestricted ingress) also apply to model-generated remediation code. A snippet that fails the checks is replaced with a note, and remaining snippets carry an "AI-generated, not reviewed" label. These checks are pattern-based and can miss unsafe constructs, so they do not replace human review.

### Policy upload key trust

The `create-policy` handler receives an `s3Key` from the caller. The key must match `policies/user-uploaded/{caller}/{uuid}.(md|txt)`, which ties the object to the authenticated caller and the server-issued upload URL. Keys outside that pattern are rejected, so a runner cannot register an arbitrary object in the policy bucket as a policy.

### Guardrails off by default

No Bedrock guardrail exists in the shipped configurations. When enabled, the guardrail runs in monitor mode and detects without blocking, and enforce mode must be set explicitly. Prompt-injection defenses in the default deployment are the data fencing, schema validation, and human review described above, not a guardrail.

### Login group seeding

`/auth/login` can add a user to Cognito groups from the `email_group_map` setting before issuing tokens. The map is deployment configuration controlled by the operator, and the sample leaves it empty. Seeding runs before authentication completes, so an operator who sets the map should treat it as a standing grant for the listed usernames. A failed group assignment fails the login. The order of seeding and token issuance is a known simplification for the sample.

## Residual risks and adopter responsibilities

- FORGE produces educational reference material, not authoritative compliance determinations or legal advice.
- Model output, remediation suggestions, pricing estimates, and generated CloudFormation require independent review and testing before production use.
- The adopter owns AWS account security, identity administration, network configuration, policy-document accuracy, data classification, budgets, and legal or regulatory determinations.
- The default `sandbox` deployment starts empty. The included policy fixtures are fictional and load only when an operator explicitly runs the seed command.
- This repository is sample code for evaluation. Do not use it in production without your own security review, testing, and hardening.
- Multi-factor authentication and Cognito advanced security are not enabled. Enable them for any real deployment.
- The sample defaults do not enable the `data_protection` controls (point-in-time recovery, access logging, customer-managed keys). Enable them or add equivalent controls.
- The optional Knowledge Base feature can add Amazon Bedrock and OpenSearch Serverless cost. Adopters must review regional availability, pricing, and service quotas before enabling it.
