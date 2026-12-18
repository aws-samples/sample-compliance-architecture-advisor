---
policy: Zero Trust Architecture Principles
authority: CISO Office (aligned with DoD ZT Reference Architecture v2.0)
applies_to: All new and migrated AWS workloads
last_reviewed: 2026-06-01
---

# Zero Trust Architecture in AWS

This document operationalizes the DoD Zero Trust Reference Architecture
v2.0 for AWS workloads. The seven pillars below must each be addressed
in every architecture review.

## The seven pillars

### 1. User

- **Authentication:** IAM Identity Center as the only authentication
  surface. No standalone IAM users for humans. Hardware FIDO2 MFA
  required; TOTP only as a fallback for L1/L2 environments.
- **Authorization:** Role-based access control via permission sets.
  Just-in-time elevation for production via AWS IAM Identity Center
  with session ≤ 4 hours.
- **Continuous validation:** Session token revocation when device
  posture degrades or HR status changes. Re-authentication required
  every 8 hours regardless of activity.

### 2. Device

- **Trusted device required.** AWS console + CLI access only from
  managed endpoints (Workspaces, MDM-enrolled laptops).
- **Device posture signals** consumed via AWS Verified Access:
  patch level, EDR status, disk encryption, certificate presence.
- **Bring-your-own-device:** never permitted for CUI or higher.

### 3. Application & Workload

- **Mutual TLS (mTLS) east-west.** AWS App Mesh or service mesh
  (Istio on EKS) for inter-service authentication.
- **Workload identity:** IRSA on EKS, Task Roles on ECS, execution
  roles on Lambda. No shared service accounts.
- **Image provenance:** ECR with `ImmutableTags`, signature
  verification via Sigstore/Cosign, vulnerability scan must show
  zero `HIGH`+ before deploy.

### 4. Data

- **Classification-driven encryption.** Every dataset tagged per
  [[data-classification]]; encryption posture computed from
  classification.
- **DLP at boundaries:** Macie on S3 with PII finding actions,
  Network Firewall payload inspection on egress.
- **Field-level encryption** for the highest-sensitivity fields
  (SSN, ITAR identifiers, credentials at rest).

### 5. Network & Environment

- **Software-defined perimeter:** no flat networks. VPC-per-workload
  with explicit Transit Gateway routing tables.
- **Micro-segmentation:** security groups scoped per role (web tier,
  app tier, data tier). NACLs as a second layer for production.
- **Default-deny egress:** outbound traffic restricted by Network
  Firewall FQDN allowlist or VPC endpoints only. No NAT Gateway
  with unrestricted egress for CUI workloads.

### 6. Automation & Orchestration

- **Infrastructure as code only.** Terraform or CDK; no console
  changes to production. SCPs deny `*:Create*` from the console.
- **Policy-as-code:** OPA/Gatekeeper on EKS, AWS Config rules,
  CloudFormation Guard on CDK templates pre-deploy.
- **Deployment gates:** vulnerability scan, IaC policy scan, drift
  detection — all must pass before promotion.

### 7. Visibility & Analytics

- **Single pane of glass:** Security Hub + Detective + a SIEM
  (Splunk, Sentinel, Chronicle).
- **User and entity behavior analytics:** GuardDuty IAM anomaly
  detection, Macie sensitive-data discovery, custom queries on
  CloudTrail Lake for high-risk patterns.
- **Continuous control validation:** AWS Audit Manager scans the
  workload daily against the applicable framework.

## Common Zero Trust gaps in AWS

1. **Long-lived IAM access keys** — even for CI/CD, prefer OIDC
   federation to GitHub Actions / GitLab CI.
2. **VPC peering as a substitute for service mesh.** Peering carries
   broad network reach; ZT requires per-flow authorization.
3. **`Principal: "*"` in IAM/KMS/S3 policies** with only IP-based
   conditions — IPs are not identity in ZT.
4. **MFA required on console but not on CLI** — must be enforced on
   both.
5. **Lambda invocations from API Gateway without authorizer** —
   public Lambda invokes equal default-allow.
6. **CloudTrail in some accounts but not all** — ZT requires
   uniform telemetry.
