# Approved AWS Services

## Compute
- **AWS Lambda** — Preferred for event-driven, stateless workloads. Max 15-minute execution.
- **Amazon ECS on Fargate** — Preferred for containerized workloads. No EC2 management required.
- **Amazon EKS on Fargate** — Approved for Kubernetes workloads when ECS is insufficient.
- **Amazon EC2** — Approved only when Lambda/Fargate cannot meet requirements (e.g., GPU, long-running processes). Must use approved AMIs only.

### Not Approved
- EC2 with public IP addresses directly attached (use ALB/NLB instead)
- Self-managed Kubernetes (use EKS)
- AWS Lightsail

## Storage
- **Amazon S3** — Default object storage. Must have encryption enabled (SSE-S3 minimum, SSE-KMS preferred).
- **Amazon EFS** — Approved for shared file system needs with Fargate/EC2.
- **Amazon EBS** — Approved only with EC2 instances. Must be encrypted.

### Not Approved
- S3 buckets with public access
- Unencrypted EBS volumes

## Database
- **Amazon Aurora (PostgreSQL or MySQL)** — Preferred relational database. Must use Multi-AZ.
- **Amazon DynamoDB** — Preferred NoSQL database. Must enable point-in-time recovery.
- **Amazon ElastiCache (Redis)** — Approved for caching layers.
- **Amazon RDS** — Approved only when Aurora is not available for the engine (e.g., Oracle, SQL Server).

### Not Approved
- Self-managed databases on EC2
- RDS Single-AZ for production workloads
- DynamoDB without point-in-time recovery

## Networking
- **Amazon VPC** — Required for all non-serverless workloads.
- **AWS Transit Gateway** — Required for cross-VPC connectivity.
- **Elastic Load Balancing (ALB/NLB)** — Required for internet-facing workloads.
- **Amazon Route 53** — Required for DNS management.
- **AWS PrivateLink** — Required for accessing AWS services from VPC without internet.
- **Amazon API Gateway** — Required as the front door for serverless HTTP/REST APIs (HTTP API preferred for cost, REST API for advanced features). Internet-facing APIs must be fronted by AWS WAF per the Security list and must use a JWT or IAM authorizer on every route except a documented unauthenticated login endpoint. GovCloud availability and FedRAMP authorization are **unconfirmed** — see "Services pending GovCloud / FedRAMP confirmation" below before using for CUI or higher.
- **Amazon CloudFront** — Approved for internal and confidential workloads only, as the CDN in front of S3-hosted static front ends. Origin access must use an Origin Access Control with the bucket kept private. **Not approved for CUI or higher** — see "Services not approved for CUI or higher" below; this entry does not override that restriction.

### Not Approved
- VPC Peering (use Transit Gateway)
- Internet Gateways without NAT Gateway for private subnets
- Direct Connect without encryption

## Security
- **AWS IAM** — Required for all access control.
- **AWS KMS** — Required for encryption key management.
- **AWS Secrets Manager** — Required for secrets storage.
- **Amazon GuardDuty** — Must be enabled in all accounts.
- **AWS CloudTrail** — Must be enabled in all accounts with S3 logging.
- **AWS Config** — Must be enabled for compliance monitoring.
- **AWS WAF** — Required for all internet-facing applications.
- **Amazon Cognito** — Approved for application user authentication and JWT issuance via user pools. Directory-sourced or federated identities are preferred over locally-managed users; pools serving defense workloads must be admin-create-only with self-service sign-up disabled. GovCloud availability and FedRAMP authorization are **unconfirmed** — see "Services pending GovCloud / FedRAMP confirmation" below before using for CUI or higher.
- **AWS Certificate Manager** — Approved for issuing and renewing TLS certificates on approved load balancers, CloudFront distributions, and API Gateway custom domains. Private certificate issuance is governed by the ACM Private CA line under "Services that must be in GovCloud for CUI workloads" below. GovCloud availability and FedRAMP authorization are **unconfirmed** — see "Services pending GovCloud / FedRAMP confirmation" below before using for CUI or higher.
- **AWS Directory Service** — Approved as the managed connection to an existing enterprise Active Directory (AD Connector) for LDAP-backed authentication. Directory traffic must remain inside the VPC, and LDAPS certificate verification must be enabled for production workloads. GovCloud availability and FedRAMP authorization are **unconfirmed** — see "Services pending GovCloud / FedRAMP confirmation" below before using for CUI or higher.

### Not Approved
- IAM users with long-term credentials (use roles/SSO)
- Storing secrets in environment variables or code
- Security groups with 0.0.0.0/0 ingress on non-80/443 ports

## Application Integration
- **Amazon SQS** — Preferred message queue.
- **Amazon SNS** — Preferred pub/sub messaging.
- **Amazon EventBridge** — Preferred event bus for event-driven architectures.
- **AWS Step Functions** — Preferred for workflow orchestration.

## Monitoring & Observability
- **Amazon CloudWatch** — Required for all workloads (logs, metrics, alarms).
- **AWS X-Ray** — Required for distributed tracing in microservices.
- **Amazon CloudWatch Synthetics** — Approved for endpoint monitoring.

## AI/ML
- **Amazon Bedrock** — Preferred for generative AI workloads.
- **Amazon Bedrock Knowledge Bases** — Approved for retrieval-augmented generation over approved document sources. Data source buckets must follow the S3 encryption rules above. Inherits the Bedrock region restriction: not approved for CUI or higher outside `us-gov-west-1`.
- **Amazon Bedrock Agents** — Approved for orchestrated, tool-using generative AI workloads. Action groups may only invoke services on this approved list. Inherits the Bedrock region restriction: not approved for CUI or higher outside `us-gov-west-1`.
- **Amazon OpenSearch Serverless** — Approved in commercial regions only, and only as the vector store backing an Amazon Bedrock Knowledge Base. Collections must be encrypted with a customer-managed KMS key and reachable via PrivateLink, not a public endpoint. GovCloud availability and FedRAMP authorization are **unconfirmed** — see "Services pending GovCloud / FedRAMP confirmation" below before using for CUI or higher.
- **Amazon SageMaker** — Approved for custom ML model training and hosting.

## Defense-contractor restrictions

The general approved-services lists above apply to **internal** and
**confidential** workloads only. Defense workloads carry additional
restrictions that override the general lists:

### Region restrictions

| Workload tier | Allowed regions |
|---------------|-----------------|
| Internal / Confidential | `us-east-1`, `us-east-2`, `us-west-1`, `us-west-2` |
| CUI / FOUO (NIST 800-171) | Above + `us-gov-west-1`, `us-gov-east-1` (preferred) |
| CMMC L3 / DFARS 7012 CDI | `us-gov-west-1`, `us-gov-east-1` (preferred) |
| FedRAMP High | `us-gov-west-1`, `us-gov-east-1` (preferred) |
| ITAR / Export-controlled | **`us-gov-west-1`, `us-gov-east-1` only** |

See [[itar]], [[cmmc-level-3]], [[fedramp-high]], [[nist-800-171]],
and [[dfars-7012]] for the underlying authority.

### Services not approved for CUI or higher

These commercial-region services are not currently approved for CUI
or higher even when the data is encrypted, because they may transit
non-US infrastructure or be operated by non-US-vetted personnel:

- **Amazon CloudFront** — edge locations outside the US.
- **AWS Global Accelerator** — same.
- **Amazon Route 53 latency-based routing** — implies cross-region
  reach.
- **Amazon SES from commercial regions** — mail relays in non-US
  jurisdictions.
- **AWS Marketplace third-party products** — case-by-case empowered-
  official review required.
- **Amazon Bedrock outside `us-gov-west-1`** — confirm the model
  endpoint region.
- **Amazon DataZone, Amazon Q Developer, Amazon QuickSight** — verify
  regional residency for the dataset.

A service named in this section may also appear on the general
approved-services lists above, because those lists govern internal and
confidential workloads while this section governs CUI and higher. Where
the two overlap — Amazon CloudFront and Amazon Bedrock both do — the
restriction in this section governs for CUI or higher, per the
override rule stated at the top of these defense-contractor
restrictions. A general-list entry never grants CUI eligibility.

### Services pending GovCloud / FedRAMP confirmation

These services back the FORGE platform itself and are approved for
internal and confidential workloads, but their GovCloud region
availability and FedRAMP authorization boundary have **not** been
verified by this document. Treat them as not approved for CUI or
higher until an empowered official confirms current status against
the AWS Services in Scope listing:

- **Amazon Bedrock Knowledge Bases** — confirm the feature itself is
  offered in `us-gov-west-1`, not merely the base Bedrock runtime.
- **Amazon Bedrock Agents** — same; confirm agent orchestration and
  action groups are available in the GovCloud region.
- **Amazon OpenSearch Serverless** — confirm both GovCloud
  availability and whether the vector collection type falls inside
  the FedRAMP High authorization boundary. Amazon OpenSearch Service
  (provisioned) is not an automatic substitute; it requires its own
  re-validation.
- **Amazon Cognito** — confirm whether user pools are offered in
  `us-gov-west-1` / `us-gov-east-1`, and whether the pool
  configuration in use falls inside the FedRAMP High authorization
  boundary. Availability of the base service does not imply the
  hosted-UI and federation features are in scope.
- **Amazon API Gateway** — confirm GovCloud availability for the HTTP
  API type specifically. HTTP API and REST API are separate offerings
  and regional parity between them must not be assumed.
- **AWS Certificate Manager** — confirm GovCloud availability and
  whether public certificate issuance, as distinct from ACM Private
  CA, is inside the FedRAMP High boundary.
- **AWS Directory Service** — confirm which directory types are
  offered in GovCloud and their individual FedRAMP status. AD
  Connector and Managed Microsoft AD are authorized separately. The
  sample's own sign-in uses Amazon Cognito and does not use a
  directory service.

Until that confirmation is recorded, CUI or higher deployments must
not depend on these services. See [[fedramp-high]] and
[[dfars-7012]] for the underlying authorization requirement.

### Services that must be in GovCloud for CUI workloads

These services have GovCloud equivalents and must be used in GovCloud
for CUI:

- All identity / access services (IAM Identity Center, IAM)
- All audit services (CloudTrail, CloudWatch Logs, Config)
- All security services (GuardDuty, Security Hub, Inspector, Macie)
- All key management (KMS, Secrets Manager, ACM Private CA)

### Mandatory tags on every resource

Per [[data-classification]]:

- `forge:DataClass`
- `forge:Owner`
- `forge:Program`
- `forge:RetentionDays`

Plus, for export-controlled workloads, per [[export-control-tagging]]:

- `forge:ExportControl`
- `forge:USPersonsOnly`
- `forge:ExportPOC`

SCPs deny resource creation that lacks the required tags.

## Cost Estimation

All architecture recommendations must include a cost estimate. Refer to the **pricing-and-discounts** policy document for:
- Active discount programs (EDP, Savings Plans, Reserved Instances)
- Service-specific pricing guidance
- Required output format for cost estimates

Apply discounts in priority order: Reserved Instances → Savings Plans → EDP → On-Demand.
