---
framework: DFARS 252.204-7012
version: DFARS Subpart 204.73
authority: U.S. Department of Defense (DoD)
applies_to: All DoD contracts and subcontracts where Covered Defense Information (CDI) is processed, stored, or transmitted
last_reviewed: 2026-06-01
---

# DFARS 252.204-7012 — Safeguarding Covered Defense Information

DFARS clause 252.204-7012 ("Safeguarding Covered Defense Information and
Cyber Incident Reporting") is the primary contractual mechanism by which
DoD requires NIST SP 800-171 compliance and 72-hour incident reporting
on cloud workloads handling Covered Defense Information (CDI).

## What is CDI?

Covered Defense Information includes:

- **Controlled Technical Information (CTI)** — military or space
  application technical information with restricted distribution
  (Distribution Statements B–F per DoDI 5230.24).
- **Critical Information** — CIL items per OPSEC programs.
- **Export-Controlled Information** — ITAR/EAR-restricted technical
  data (see [[itar]] for additional controls).
- **Other CUI** — DoD-marked CUI including financial, contract, and
  acquisition-sensitive information.

Mark every dataset with its CDI classification before it enters AWS.
The classification drives region selection and SCP scope.

## Required cloud-service safeguards

Per DFARS 252.204-7012(b)(2)(ii), if the contractor uses an external
cloud service to process CDI, the cloud service provider must:

1. Meet security requirements **equivalent to** the FedRAMP Moderate
   baseline at minimum. AWS GovCloud (US) and AWS US East/West regions
   meet this for FedRAMP High services.
2. Comply with **NIST SP 800-171** controls. See [[nist-800-171]] for
   the implementation map.
3. **Report cyber incidents within 72 hours** of discovery to DoD via
   DIBNet (https://dibnet.dod.mil/).
4. **Submit malicious software** identified during the incident to
   DC3.
5. **Preserve forensic data and images** for at least 90 days from
   submission of the incident report.
6. **Provide DoD access** to additional information or equipment for
   forensic analysis.

## Implementation in AWS

### Cloud-service equivalency (b)(2)(ii)(D))

- Use AWS GovCloud (US) by default for any CDI workload.
- AWS US commercial regions are permissible only when:
  - The specific service is FedRAMP High Authorized **and**
  - The customer-side configuration matches the SSP **and**
  - The contracting officer has issued written acceptance.

### Incident detection (precondition for 72-hour reporting)

- **GuardDuty** in every region of every in-boundary account, with
  findings aggregated to the central security account.
- **Security Hub** with the CIS, NIST 800-53 Rev 5, and AWS
  Foundational Best Practices standards enabled.
- **Macie** on all S3 buckets that may receive CDI to detect
  unintended classification drift.
- **EventBridge rules** routing GuardDuty `HIGH` and `CRITICAL`
  findings to:
  - PagerDuty / Opsgenie / Slack security channel for human
    response
  - A Lambda that begins an automated forensic snapshot of affected
    resources

### 72-hour reporting workflow

The clock starts when the contractor **discovers** the incident
(not when it occurred, and not when it was confirmed).

| Hour | Action |
|------|--------|
| T+0 | GuardDuty/Security Hub finding triages to on-call. Severity assessed. |
| T+0–4 | Incident lead validates (true positive vs. false positive). |
| T+4–24 | Forensic snapshots taken: EBS snapshots of affected EC2/EKS nodes, S3 versioning + Object Lock for affected buckets, CloudTrail Lake query for the impact window. |
| T+24–48 | Initial DIBNet report drafted. Empowered official review. |
| T+48–72 | Report filed at https://dibnet.dod.mil/ (requires DoD-approved medium assurance certificate). |
| T+72+ | Follow-up reports as new information emerges. |

### Forensic preservation (90-day minimum)

- Affected EBS volumes: snapshot to a forensics-only AWS account with
  a strict bucket policy denying any deletion before 90 days.
- Affected S3 objects: enable Object Lock in Compliance mode for a
  **minimum 90-day retention** specifically for the incident window.
- CloudTrail Lake events: 90-day retention is the floor; full event
  history retained for 1 year minimum, 7 years for FedRAMP High.
- Memory dumps (if applicable): SSM Run Command captures via
  `AWS-CreateProc` documents into the forensics S3 bucket.

### DoD access provision (b)(2)(ii)(F))

When DoD requests forensic access:

- Provision a **read-only IAM role** in the forensics account. Do not
  trust an external account ID by itself. Limit the trust policy principal
  to the specific DoD IAM role ARN or ARNs provided through the authorized
  incident-response process, and require a unique `sts:ExternalId`
  condition value agreed through a separate channel. Where the DoD access
  process supports it, also require `sts:SourceIdentity` so each assumed-role
  session is attributable in CloudTrail. Rotate or remove the trust and the
  external ID when the access window closes.
- Grant access to: the snapshot bucket, the CloudTrail Lake event
  data store for the impact window, and the affected resource
  configurations from AWS Config.
- All DoD access is itself logged to CloudTrail; provide the access
  log to the contracting officer at incident close.

## Flow-down

DFARS 7012 must flow down to all subcontractors handling CDI. When
generating an architecture for a prime contractor, include a callout
in the boundary diagram for any sub-tier component (third-party SaaS,
managed services) that will receive CDI; that sub-tier must
independently certify 7012 compliance.
