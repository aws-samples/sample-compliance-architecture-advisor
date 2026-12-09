---
policy: Export-Control Tagging & Access Control
authority: Empowered Export Compliance Officer
applies_to: All AWS resources that may process, store, or transit ITAR/EAR-restricted data
last_reviewed: 2026-06-01
---

# Export-Control Tagging & Access Control

This policy operationalizes [[itar]] for AWS resources. Every resource
that may hold export-controlled data must be tagged at creation time
and access-restricted to verified US persons.

## Required resource tags

```
forge:ExportControl    = "ITAR" | "EAR" | "none"
forge:ECCN             = "<ECCN code>"   # if EAR
forge:USMLCategory     = "<roman numeral>"  # if ITAR (e.g., "VIII", "XI")
forge:USPersonsOnly    = "true" | "false"
forge:ExportPOC        = "<empowered official IAM identity>"
```

SCPs enforce that:

- A resource tagged `ITAR` must be in `us-gov-west-1` or `us-gov-east-1`.
- A resource tagged `ITAR` cannot be peered, replicated, or
  cross-account-shared with any account that does not also have an
  `ExportControl=ITAR` boundary.
- A resource tagged `USPersonsOnly=true` cannot be accessed by an IAM
  principal whose `forge:USPerson` attribute is not `true`.

## US Person verification

The `forge:USPerson` attribute is set on IAM Identity Center user
profiles via an HR sync. The HR system of record is the authoritative
source; AWS never lets an admin self-attest US personhood.

| Status | `forge:USPerson` |
|--------|------------------|
| US citizen | `true` |
| Lawful permanent resident (green card) | `true` |
| Properly licensed foreign national (TAA, MLA, DSP-5) | `true` (with `forge:LicenseRef` tag) |
| Foreign national without license | `false` |
| Status unverified | `false` (default-deny) |

When an employee's status changes (separation, license expiry,
visa change), the HR sync removes the `true` value within 24 hours.
A nightly Lambda audits `forge:USPerson=true` IAM principals against
the HR roster and revokes group membership for any drift.

## Approved AWS services for ITAR

The following are explicitly approved for ITAR data in AWS GovCloud:

- Amazon S3, EBS, EFS (with CMK in GovCloud)
- Amazon RDS, Aurora, DynamoDB
- AWS Lambda (in VPC)
- Amazon ECS on Fargate, Amazon EKS
- AWS KMS, Secrets Manager, Systems Manager Parameter Store
- AWS Identity Center, IAM
- CloudTrail, CloudWatch, Config, GuardDuty, Security Hub, Inspector
- Amazon VPC, ALB/NLB, Network Firewall, AWS PrivateLink

The following are **not** approved for ITAR even in GovCloud and must
have empowered-official approval before use:

- Amazon Bedrock (when the model is hosted outside GovCloud — verify
  endpoint region)
- AWS AppFlow (third-party integrations)
- Amazon QuickSight (verify dataset region)
- Amazon SES (mail relays may transit non-GovCloud infrastructure)
- AWS DataSync to non-GovCloud destinations
- Amazon CloudFront (edge locations outside GovCloud)
- AWS Marketplace AMIs (verify the publisher's ITAR posture)

## Audit trail

Every access event on an ITAR-tagged resource is logged to a
GovCloud-only CloudTrail data event stream. Logs are reviewed by the
Empowered Export Compliance Officer:

- **Weekly:** all `s3:GetObject` events on ITAR-tagged buckets,
  cross-referenced against the US-person roster.
- **Monthly:** all KMS `Decrypt` events on ITAR-tagged keys.
- **Quarterly:** attestation that no `forge:USPerson=false` principal
  accessed any `forge:ExportControl=ITAR` resource.

Anomalies (geographic drift, off-hours access, unusual volume)
trigger an immediate Suspected Export Violation review.

## Voluntary disclosure preparation

Maintain a runbook for filing a voluntary disclosure to the DDTC if
an export violation occurs:

1. Stop access to affected resources.
2. Assemble the access record from CloudTrail.
3. Identify the data, the foreign person(s) involved, and the duration.
4. Convene with general counsel and the empowered official.
5. File within 60 days of discovery via the DDTC's online portal.

The voluntary-disclosure pathway typically reduces civil penalties
substantially compared to a referral or audit finding.
