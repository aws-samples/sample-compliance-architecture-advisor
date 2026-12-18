---
policy: Data Classification & Handling
authority: Corporate Information Security
applies_to: All workloads, all regions, all services
last_reviewed: 2026-06-01
---

# Data Classification & Handling Policy

Every dataset in AWS must carry a classification tag. The classification
drives every other architectural decision: region selection, encryption
posture, network boundary, IAM model, retention.

## Tiers

| Tier | Examples | AWS Region | Encryption | Network |
|------|----------|------------|------------|---------|
| **Public** | Marketing site, public APIs, open datasets | Any AWS region | TLS in transit | Public/private |
| **Internal** | Employee data, internal tooling, non-CUI business data | US regions only | KMS at rest, TLS in transit | Private subnets, internet egress through inspection |
| **Confidential** | Financials, legal, customer PII, IP | US regions, customer-managed KMS | CMK at rest, TLS 1.2+ | Private subnets, no internet egress |
| **CUI / FOUO** | DoD CUI, federal CUI, NOFORN | GovCloud or approved US region with SCP | CMK with key policy restrictions, FIPS endpoints | Isolated VPC, egress to allowlist only |
| **Export-Controlled** | ITAR technical data, EAR-restricted technology | AWS GovCloud (US) only | CMK in GovCloud | Isolated VPC, no commercial-region peering |
| **Classified** | SECRET / TOP SECRET (with SCI compartments) | AWS Top Secret / Secret region | NSA-approved | Air-gapped, JWICS/SIPRNet only |

## Mandatory tagging

Every AWS resource that may hold data must carry these tags at
provisioning time:

- `forge:DataClass` — one of `public`, `internal`, `confidential`,
  `cui`, `export-controlled`, `classified`
- `forge:Owner` — IAM Identity Center user identifier of the data
  owner
- `forge:Program` — DoD program code, contract number, or
  internal program identifier
- `forge:RetentionDays` — integer days the data must be retained;
  AWS Backup uses this to compute lifecycle

SCPs deny resource creation that lacks `forge:DataClass`. Resources
are quarantined nightly if any required tag is missing.

## Cross-tier data flow

Data **may** flow up the classification scale (Public → Confidential →
CUI). It may **not** flow down without a documented downgrade decision:

- Confidential → Internal: requires data-owner approval, recorded in
  the data-flow registry.
- CUI → anything below: requires a DD Form 254 review and contracting
  officer concurrence.
- Export-Controlled → anything below: requires an empowered Export
  Compliance Officer review and DDTC notification if public release.
- Classified: never downgrades through cloud automation.

## Aggregation considerations

A dataset that is `internal` on its own may become `confidential` or
higher when combined with other datasets. Examples:

- Employee badge logs (internal) + travel records (internal) →
  movement pattern (confidential).
- Public open-source intelligence + internal contract data → CUI for
  the program.
- Multiple unclassified data points about a USML item →
  export-controlled in aggregate.

When designing an architecture, the **highest classification of any
data the system processes** drives the architecture's tier — not the
lowest, and not the average.
