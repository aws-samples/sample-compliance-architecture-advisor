---
framework: FedRAMP High
version: Rev 5
authority: FedRAMP PMO / NIST SP 800-53 Rev 5
applies_to: Cloud services processing federal data with high-impact confidentiality, integrity, or availability
last_reviewed: 2026-06-01
---

# FedRAMP High — AWS Implementation Guidance

FedRAMP High covers federal information systems where the loss of
confidentiality, integrity, or availability would have a **severe or
catastrophic** adverse effect. NIST SP 800-53 Rev 5 High baseline applies.

For defense workloads, FedRAMP High is the typical floor; CMMC L3 layers
on top of it. Use this document for non-DoD federal customers (DHS, DOJ,
intelligence-adjacent civilian agencies) where CMMC does not apply.

## Region & service constraints

- **AWS GovCloud (US)** is the default landing zone. Commercial regions
  are permissible only when the service is FedRAMP High authorized in
  commercial *and* a 3PAO has reviewed the customer-side configuration.
- All AWS services used must appear on the FedRAMP Marketplace as
  "FedRAMP High Authorized" (or "FedRAMP Moderate" with a documented
  acceptance of risk and compensating controls).
- The FedRAMP Marketplace status of each service should be checked
  quarterly; a service moving from "In Process" to "Authorized" may
  unlock new architecture options.

## Required controls

### Access Control (AC)

- **AC-2** (Account Management): centralized lifecycle in IAM Identity
  Center; automated deprovisioning within 24 hours of separation.
- **AC-6** (Least Privilege): no use of `*:*` in customer-managed
  policies; AWS-managed policies are permitted only for break-glass.
- **AC-17** (Remote Access): all administrative access through Session
  Manager (SSM) — no inbound SSH/RDP. Session logs encrypted with CMK
  and retained for the system retention period.

### Audit & Accountability (AU)

- **AU-2** event types must include: account management, privileged use,
  data reads on CUI/FOUO buckets, KMS key usage, configuration changes
  to boundary resources.
- **AU-9** log integrity: CloudTrail log file validation **required**.
  Log archive bucket must use Object Lock in Compliance mode.
- **AU-11** retention: ≥ 1 year online, ≥ 3 years offline. Most agencies
  require 7 years total; confirm with the AO.

### System & Communications Protection (SC)

- **SC-7** boundary protection: VPC isolation, ALB/NLB ingress only,
  egress through inspection (Network Firewall or third-party NGFW).
- **SC-8** transmission confidentiality: TLS 1.2 minimum end-to-end,
  including all internal east-west traffic in the VPC.
- **SC-13** cryptographic protection: FIPS 140-2/3 validated modules
  exclusively. AWS KMS in FIPS endpoint mode satisfies this.
- **SC-28** protection of information at rest: CMK encryption on all
  storage holding High-impact data.

### Contingency Planning (CP)

- **CP-9** backups: daily incremental, weekly full, cross-region (within
  US-only authorized regions) replication for High systems. AWS Backup
  with vault lock recommended.
- **CP-10** recovery: tested annually with documented RTO/RPO. Multi-AZ
  is the floor; multi-region required for High availability designation.

### Continuous Monitoring (CA)

- **CA-7**: GuardDuty + Security Hub + Config + Inspector + Macie (for
  S3 with PII) enabled in every region of every in-boundary account.
  Findings aggregated to a central security account; high/critical
  findings auto-paged to on-call.
- Monthly vulnerability scans of all in-boundary EC2/EKS workloads via
  Inspector with reports archived for 1 year.

## Notable service caveats

| Service | Status | Notes |
|---------|--------|-------|
| Amazon Bedrock | FedRAMP High in `us-gov-west-1` (Anthropic Claude family) | Approved for FedRAMP High GenAI workloads |
| AWS Lambda | Authorized | Must be in VPC if processing High data |
| Amazon S3 | Authorized | CMK + Object Lock for log archives |
| Amazon DynamoDB | Authorized | Enable PITR, encryption with CMK |
| Amazon Aurora | Authorized | Multi-AZ required, IAM auth preferred over passwords |
| Amazon EKS | Authorized | Private endpoint only, control plane logging on |
| AWS IAM Identity Center | Authorized | Required for human access |
| Amazon Workspaces | Authorized | Required for any analyst desktop access |
| AWS Marketplace AMIs | Case-by-case | Verify the AMI publisher's own FedRAMP status |

## Boundary documentation requirements

Every FedRAMP High system must publish:

1. **System Security Plan (SSP)** keyed to NIST 800-53 Rev 5 High.
2. **Authorization Boundary Diagram (ABD)** — every in-scope account,
   VPC, and service.
3. **Data flow diagram** — every CUI/PII data path with classification.
4. **POA&M** — open findings with target close dates.
5. **Continuous Monitoring report** — monthly to the AO.

The Architect UI must include the boundary diagram with every
generated architecture for FedRAMP High workloads.
