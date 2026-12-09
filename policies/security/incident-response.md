---
policy: Cloud Incident Response
authority: Cyber Security Operations Center (CSOC)
applies_to: All AWS workloads
last_reviewed: 2026-06-01
---

# Cloud Incident Response Policy

This policy defines required detection, containment, eradication, and
recovery capabilities for AWS workloads. It implements NIST SP 800-61
Rev 2 in an AWS-native control set.

## Detection capabilities (required on every workload)

| Source | Required configuration |
|--------|-----------------------|
| **GuardDuty** | Enabled in every region of every in-boundary account. S3 protection, EKS protection, Malware Protection, RDS protection all enabled for CUI/Confidential workloads. |
| **Security Hub** | Enabled with AWS Foundational Best Practices, CIS, and NIST 800-53 Rev 5 standards. Findings aggregated to the central security account. |
| **AWS Config** | Conformance pack for the workload's classification (`Operational-Best-Practices-for-CMMC-Level-2`, `-FedRAMP-High`, etc.). |
| **CloudTrail** | Organization trail with management + data events, log file validation, KMS encryption, Object Lock retention 1 year minimum. |
| **VPC Flow Logs** | Every VPC, ALL traffic for CUI workloads, REJECT minimum for others. Stream to CloudWatch Logs and S3. |
| **WAF Logs** | Every public-facing ALB / API Gateway. Logged to S3 with KMS-CMK encryption. |
| **Inspector** | Enabled in every region. EC2, ECR, and Lambda scanning all on. |

## Severity & response time

| Severity | Examples | Response time | Escalation |
|----------|----------|---------------|------------|
| **P1 — Critical** | Confirmed CUI exfiltration, ransomware on production, root credential compromise | 15 min ack, 1 hr containment | CSOC lead, CTO, Legal, Comms |
| **P2 — High** | Suspected exfiltration, privilege escalation, GuardDuty `HIGH` finding | 30 min ack, 4 hr containment | CSOC lead |
| **P3 — Medium** | Anomalous IAM activity, public-bucket policy attempt, unauthorized region usage | 4 hr ack, 24 hr containment | On-call |
| **P4 — Low** | Reconnaissance scans, expired certificates, drift from baseline | Next business day | On-call |

## Required runbooks (must exist before workload goes to production)

1. **Compromised IAM credential** — disable, rotate, audit usage,
   restore.
2. **Compromised EC2 instance** — isolate (security group swap),
   snapshot, terminate, redeploy.
3. **Compromised EKS pod** — cordon node, capture pod, drain, replace
   image with verified hash.
4. **Public S3 bucket exposure** — block public access at account
   level (already enforced via SCP), audit affected objects via
   CloudTrail data events, notify data owner.
5. **Ransomware on EBS** — isolate, restore from immutable backup,
   forensics.
6. **DDoS on internet-facing endpoint** — AWS Shield Advanced
   coordinator engagement, WAF rate-based rule, CloudFront geographic
   block if applicable.
7. **CUI / 7012 incident** — see [[dfars-7012]] for the 72-hour
   reporting workflow.

## Forensic preservation

When an incident is declared, automatic preservation begins:

- **EBS volumes** of affected instances: EventBridge rule fires
  `CreateSnapshot` with tags including the incident ID and a
  `forge:DoNotDelete=true` tag. SCP denies snapshot deletion when
  this tag is present.
- **S3 affected objects**: bucket-level Object Lock toggled to
  Compliance mode for the incident window (90 days minimum).
- **CloudTrail Lake**: incident window query saved as a "saved query"
  with a 7-year retention.
- **Memory** (if needed): SSM Run Command `AWS-CreateProc` against
  affected hosts, output to a forensics-only S3 bucket.
- **Network captures** (if traffic recording is on): VPC Traffic
  Mirroring sessions for the incident window are preserved.

The forensics account is a separate AWS account with no production
workloads, accessed only by named CSOC personnel via IAM Identity
Center with hardware MFA.

## Communications

Internal-only incidents (no regulated data, no external customers):
notify the engineering manager and security@ within 4 hours.

Regulated-data incidents (CUI/FedRAMP/PII):

- DoD CDI: DIBNet within 72 hours per [[dfars-7012]]
- ITAR: empowered Export Compliance Officer + DDTC voluntary
  disclosure within 60 days per [[itar]]
- FedRAMP High: AO notification within 1 hour per agency-specific
  ConMon plan
- PII (state breach laws): general counsel within 24 hours; state
  AG notifications per applicable law within 30–90 days

Customer notifications: only after general counsel sign-off. Never
share internal investigation details directly with customers; use
the post-incident summary template.

## Lessons learned (mandatory within 30 days of P1/P2 close)

- Root cause analysis published to the security wiki.
- SCP / Config rule added to make recurrence structurally impossible
  (preferred over "we'll be more careful next time").
- Tabletop scenario added to the quarterly exercise rotation.
- Detection gap closed if the incident wasn't caught by existing
  alerting.
