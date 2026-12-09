---
framework: CMMC Level 3
version: 2.0
authority: DoD CIO
applies_to: Controlled Unclassified Information (CUI) and Federal Contract Information (FCI) handling DoD programs
last_reviewed: 2026-06-01
---

# CMMC 2.0 Level 3 — AWS Implementation Guidance

Cybersecurity Maturity Model Certification (CMMC) Level 3 applies to defense
contractors handling CUI on programs designated by the DoD as having a high
priority for protection. Level 3 builds on Level 2 (NIST SP 800-171) and adds
~24 additional controls drawn from NIST SP 800-172.

## Scope

A workload falls under CMMC L3 when **any** of the following are true:

- It processes, stores, or transmits CUI on a DoD prime or sub-contract.
- It supports a DoD program designated for L3 (Critical Programs and High
  Value Assets list).
- A flow-down clause from a higher-tier contract requires it.

When in doubt, treat the workload as L3 in the boundary diagram and
de-scope only with explicit Contracting Officer concurrence.

## Required AWS controls

### Identity & Access (AC, IA)

- **MFA on every human and break-glass identity** via IAM Identity Center
  with a hardware FIDO2 authenticator. Software TOTP is **not approved** at
  L3 for privileged users.
- **No long-lived IAM access keys.** All workload identity must use IAM
  Roles for Service Accounts (IRSA) on EKS, Task Roles on ECS, or Lambda
  execution roles. Access keys must be rotated within 30 days if a waiver
  is granted.
- **Just-in-Time access** for production via AWS IAM Identity Center
  permission sets with session duration ≤ 4 hours.
- **Privileged action logging** routed to a tamper-evident log archive
  (CloudTrail Lake with KMS-encrypted, Object Lock-enabled S3).

### Data Protection (SC, MP)

- **Encryption at rest:** customer-managed KMS keys (CMKs) only. AWS-managed
  keys are not approved for CUI. Key rotation enabled, deletion window ≥ 30
  days.
- **Encryption in transit:** TLS 1.2 minimum, TLS 1.3 preferred. ALB/NLB
  configured with `ELBSecurityPolicy-TLS13-1-2-2021-06` or stricter.
- **FIPS 140-2/3 validated cryptographic modules.** Use AWS KMS in
  FIPS-validated mode (`kms-fips.{region}.amazonaws.com` endpoints).
- **No CUI in service that does not support CMK encryption.** This excludes
  several services from L3 boundaries — see Approved Services for the
  current list.

### Boundary Protection (SC)

- **Workload isolated in a dedicated VPC** with no peering or transit
  attachments to non-CUI environments.
- **No public IP addresses on CUI compute.** All ingress through ALB/NLB
  in front-end subnets; ALB protected by AWS WAF with managed rule sets
  (Core, Known Bad Inputs, IP Reputation).
- **Egress restricted to allowlisted destinations only** via VPC
  endpoints, NAT Gateway with FQDN filtering (Network Firewall), or
  no egress at all.
- **GuardDuty + Security Hub + Inspector** enabled in every account in
  the boundary, with findings forwarded to the central security account.

### Audit & Accountability (AU)

- **CloudTrail organization trail** capturing all management and data
  events, delivered to a dedicated log-archive account, with KMS
  encryption and Object Lock retention ≥ 1 year (3 years preferred).
- **VPC Flow Logs** at the VPC level (REJECT minimum, ALL preferred for
  CUI-bearing VPCs), retained ≥ 90 days hot and ≥ 1 year cold.
- **Application logs** to CloudWatch Logs with KMS-encrypted log groups,
  exported nightly to the log archive.
- **Quarterly log integrity verification** using CloudTrail log file
  validation.

### Configuration Management (CM)

- **AWS Config** enabled in every region of every in-boundary account
  with conformance pack `Operational-Best-Practices-for-CMMC-Level-3`.
- **Service Control Policies (SCPs)** at the OU level enforcing region
  restrictions, denial of unencrypted resource creation, and prevention
  of public S3 bucket policies.
- **All infrastructure as code.** Console-driven changes to production
  are forbidden; emergency console access logs to a separate tamper-
  evident audit trail.

### Incident Response (IR)

- **72-hour incident reporting to DC3** (DIBNet) per DFARS 252.204-7012.
- **Forensic preservation** of EBS volumes via snapshot, S3 logs via
  Object Lock, and process state via SSM session manager session logs.
- **Quarterly tabletop exercises** documented with owner, scenario, and
  lessons learned.

## Region constraints

CUI must be processed and stored only in regions that meet contractual
data-residency requirements:

- **Default for CMMC L3 / DFARS 7012:** `us-gov-west-1`, `us-gov-east-1`
  (AWS GovCloud (US)).
- **Permissible with Contracting Officer approval** when no GovCloud
  equivalent service exists: `us-east-1`, `us-east-2`, `us-west-2` for the
  specific service only, with an SCP denying all other commercial regions.
- **Never permissible:** any region outside the United States.

## Common gaps to look for during review

1. CMK encryption configured but with a key policy that grants
   `kms:Decrypt` to `Principal: "*"` or to non-boundary accounts.
2. CloudTrail enabled but **without** log file validation.
3. GuardDuty enabled in one region only.
4. SCPs that deny unencrypted resource creation but with a `aws:RequestTag`
   exception that admins can self-issue.
5. WAF in front of ALB but in `Count` mode only (not `Block`).
6. KMS keys with deletion windows of 7 days (must be ≥ 30).
7. Lambda functions with environment variables holding secrets in plain
   text (must use SSM Parameter Store SecureString or Secrets Manager).
