---
framework: ITAR / EAR
version: 22 CFR 120-130 (ITAR), 15 CFR 730-774 (EAR)
authority: U.S. Department of State (DDTC) / U.S. Department of Commerce (BIS)
applies_to: Defense articles, defense services, technical data on the United States Munitions List (USML) or EAR Commerce Control List (CCL)
last_reviewed: 2026-06-01
---

# ITAR / EAR Export Control — AWS Implementation Guidance

The International Traffic in Arms Regulations (ITAR) and Export
Administration Regulations (EAR) restrict the **export and re-export**
of defense articles and technical data to non-US persons. In a cloud
context, "export" includes:

- Storing data in a region outside the US
- Allowing a non-US person (employee, contractor, support engineer) to
  view, access, or process the data
- Transmitting data through equipment located outside the US

ITAR violations carry **criminal penalties** for individuals and
multi-million-dollar fines for entities. Treat ITAR scope decisions
with the same rigor as classified information.

## Scope determination

A workload falls under ITAR when **any** of the following apply:

- It processes technical data describing items on the **U.S. Munitions
  List (USML)** — 22 CFR 121.
- It supports a manufacturing or development activity for a USML item.
- The contract explicitly cites ITAR (e.g., DFARS 252.225-7048).
- Data has been marked "EAR99 + ECCN [number]" — this is EAR, not ITAR,
  and has its own (lighter) restrictions.

When in doubt, assume ITAR until the empowered Export Compliance
Officer rules otherwise.

## Required AWS configuration

### Region (the single most important control)

- **ITAR data must reside in AWS GovCloud (US) only.** Specifically
  `us-gov-west-1` and `us-gov-east-1`. AWS GovCloud is operated by
  US-vetted personnel and physically located in the United States.
- Commercial AWS regions, including all `us-*` regions, are **not
  permitted** for ITAR data even though they are geographically in the
  US — because non-US support engineers may access the underlying
  infrastructure.
- AWS China and AWS regions outside the United States are **never**
  permitted under any circumstances.
- Edge services (CloudFront, Global Accelerator, Route 53) must be
  configured to never cache or route ITAR data through non-US edge
  locations. In practice this means **don't use CloudFront for ITAR
  workloads** — serve directly from an AWS GovCloud ALB.

### Identity (the second most important control)

- All IAM principals with access to ITAR data must be **US persons**
  (US citizens, lawful permanent residents, or properly licensed
  foreign nationals). This requires a **US Person Verification**
  workflow tied to AD attributes synced from the HR system of record.
- Federation must be from an **ITAR-cleared identity provider**.
  AWS GovCloud IAM Identity Center is suitable; commercial Identity
  Center is not.
- MFA with hardware FIDO2 token; TOTP is acceptable but not preferred.
- Session duration ≤ 4 hours for production; ≤ 1 hour for break-glass.

### Encryption (compensating control — does NOT override region/people)

- KMS CMKs in AWS GovCloud only. Cross-region replication of CMK
  metadata into commercial regions is **not permitted**.
- TLS 1.2 minimum end-to-end; TLS 1.3 preferred.
- Encryption alone is **not sufficient** to allow ITAR data in
  commercial regions. The DDTC has not approved encryption-only
  schemes as an export-compliant configuration. Region + people
  controls remain mandatory.

### Audit (export compliance)

- CloudTrail logs retained for **5 years minimum** per DDTC
  recordkeeping requirements (22 CFR 122.5).
- Every `s3:GetObject` on ITAR-classified buckets logged with
  identity, source IP, and timestamp; reviewed weekly by the Export
  Compliance Officer.
- Quarterly attestation that no non-US persons accessed ITAR data,
  signed by the empowered official.
- Any access anomaly (geographic, identity, off-hours) triggers a
  Suspected Export Violation review within 24 hours.

### Operational controls

- **No cross-account replication to commercial accounts** for any
  ITAR-classified resource.
- **No backups stored outside AWS GovCloud.** AWS Backup vaults must
  be GovCloud-only; cross-account/cross-region copy must remain
  inside GovCloud.
- **No console screenshots, no debugger memory dumps, no log
  streaming to commercial monitoring tools.** All operational data
  flows must terminate in GovCloud or in a US-based, US-person-only
  on-premises facility.

## Common architectural patterns

| Pattern | ITAR-suitable? |
|---------|---------------|
| GovCloud-only VPC, ALB, RDS, S3 | ✅ Yes (default) |
| GovCloud + commercial CloudFront in front | ❌ No (edge cache risk) |
| GovCloud + commercial Bedrock for AI | ❌ No (data leaves GovCloud) |
| GovCloud + commercial SES for outbound email | ❌ No (mail relays through commercial) |
| GovCloud + commercial CloudWatch Logs cross-account | ❌ No (commercial accounts may have non-US admins) |
| GovCloud + on-prem US-person SOC | ✅ Yes (if data link is encrypted and US-only) |

## Voluntary disclosure & DDTC reporting

If ITAR data is suspected to have been accessed by a non-US person or
stored outside an authorized region, even briefly:

1. **Stop access immediately** — disable IAM principals, revoke
   sessions, lock buckets.
2. **Preserve evidence** — CloudTrail logs, VPC Flow Logs, S3 access
   logs for the affected window.
3. **Notify the empowered Export Compliance Officer within 24 hours.**
4. **File a Voluntary Disclosure** with the DDTC within 60 days
   (preferred; reduces civil penalties).
5. **Conduct a root-cause review** and update SCPs to make the
   recurrence impossible, not just unlikely.
