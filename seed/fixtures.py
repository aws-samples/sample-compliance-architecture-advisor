#!/usr/bin/env python3
"""
FORGE curated seed fixtures — generator.

Produces an internally consistent set of PACE evaluations (with results),
policy-registry entries, framework entries, and ArchitectIQ workload
requests, emitted as DynamoDB-JSON ready for `batch-write-item`.

Why a generator instead of a static JSON blob:
  - The analysis payload (see backend/pace/src/lib/analysis-schema.ts) is
    deeply nested and every top-level field is required. Hand-authoring 9
    evaluations of it is error-prone.
  - Several invariants MUST hold or the UI renders records as broken:
      * EVALUATION RESULTS payload lives under the item's `results`
        attribute (get-evaluation-results returns Item.results).
      * The METADATA summary fields (complianceVerdict, gapCount,
        strengthCount, criticalCount) must agree with the RESULTS gaps
        array per computeComplianceVerdict (dynamo-client.ts):
          no gaps                              -> PASS
          any critical/high gap not mitigatable-> FAIL
          otherwise (all gaps mitigatable)     -> PARTIAL
      * Framework LIST reads the GSI1PK='POLICY' partition, so framework
        rows are seeded there (not GSI1PK='FRAMEWORK').
      * status must be exactly 'complete' for the dashboard stats to count
        an evaluation.
      * Zod min-lengths: gap/strength `finding` >= 10 chars;
        frameworkOverlap.frameworks >= 2 entries.
  Deriving verdicts/counts in code guarantees all of the above.

This module is imported by seed/generate.py (writes JSON to disk) and by
scripts/forge-seed.sh's loader. It has NO external dependencies (stdlib
only) so it runs anywhere Python 3.9+ is present, including CodeBuild.

The data here is FICTIONAL sample content authored for this sample. It is
domain-themed (US defense-contractor compliance) because that is the
subject of the sample, but references no real customer or engagement.
"""
from __future__ import annotations

import datetime
import uuid
from typing import Any


# Deterministic base timestamp so re-generation is reproducible (stable
# ordering in the UI and stable ids). Spread evaluations across days.
_BASE = datetime.datetime(2026, 5, 20, 12, 0, 0, tzinfo=datetime.timezone.utc)

# A single fixed seed user so audit/eval ownership is consistent and the
# records don't imply a real person. Rendered in the PACE audit list.
SEED_USER_ID = "00000000-0000-4000-8000-000000000001"
SEED_USER_LABEL = "sample-architect"

# The five defense-contractor frameworks the sample evaluates against.
FRAMEWORKS = [
    ("cmmc-level-3", "CMMC 2.0 Level 3", "CMMC Level 3",
     "DoD CUI safeguarding — 110 practices across 14 domains", 110),
    ("fedramp-high", "FedRAMP High", "FedRAMP High",
     "NIST 800-53 Rev 5 High baseline for federal cloud", 421),
    ("nist-800-171", "NIST SP 800-171 Rev 3", "NIST 800-171",
     "Protecting CUI in non-federal systems — 110 controls", 110),
    ("itar", "ITAR / EAR", "ITAR",
     "Export-controlled technical data access restrictions", 24),
    ("dfars-7012", "DFARS 252.204-7012", "DFARS 7012",
     "Safeguarding covered defense information + cyber reporting", 21),
]

FRAMEWORK_NAMES = [f[2] for f in FRAMEWORKS]


def _iso(dt: datetime.datetime) -> str:
    return dt.isoformat().replace("+00:00", "Z")


def _stable_id(*parts: str) -> str:
    """Deterministic UUID from parts so re-runs replace, not duplicate."""
    ns = uuid.UUID("12345678-1234-5678-1234-567812345678")
    return str(uuid.uuid5(ns, "|".join(parts)))


# ---- DynamoDB-JSON helpers ------------------------------------------------
def S(v: str) -> dict:
    return {"S": str(v)}


def N(v: Any) -> dict:
    return {"N": str(v)}


def BOOL(v: bool) -> dict:
    return {"BOOL": bool(v)}


def LS(items: list[str]) -> dict:
    return {"L": [S(i) for i in items]}


def L(items: list[dict]) -> dict:
    return {"L": items}


def M(d: dict) -> dict:
    return {"M": d}


# ---- Evaluation definitions ----------------------------------------------
# Each service defines its gaps and strengths at a high level; the
# generator expands them into schema-valid records and derives verdicts,
# counts, and per-framework verdict rows.
#
# gap tuple:  (dimension, framework, severity, mitigatable, finding,
#              citation, remediation_type, remediation_summary, code)
# A non-mitigatable critical/high gap makes the whole service FAIL.

def _gap(dimension, framework, severity, mitigatable, finding, citation,
         rtype=None, rsummary=None, code=None, hardstop=None):
    g = {
        "dimension": S(dimension),
        "finding": S(finding),
        "policyCitation": S(citation),
        "framework": S(framework),
        "severity": S(severity),
        "isMitigatable": BOOL(mitigatable),
    }
    if hardstop:
        g["hardStopReason"] = S(hardstop)
    if mitigatable and rtype:
        g["remediation"] = M({
            "type": S(rtype),
            "summary": S(rsummary),
            "code": S(code),
        })
    return g


def _strength(dimension, framework, finding, citation):
    return {
        "dimension": S(dimension),
        "finding": S(finding),
        "policyCitation": S(citation),
        "framework": S(framework),
    }


# 9 services: 8 conditionally-approved (PARTIAL), 1 hard-stop (Outposts FAIL).
EVALUATIONS: list[dict] = [
    {
        "service": "Amazon S3",
        "gaps": [
            _gap("Encryption at rest", "CMMC Level 3", "high", True,
                 "Default bucket encryption is not enforced with a customer-managed KMS key across all buckets.",
                 "CMMC L3 SC.L2-3.13.11", "Config Rule",
                 "Require SSE-KMS with a CMK on all buckets.",
                 "s3-bucket-server-side-encryption-enabled"),
            _gap("Access logging", "NIST 800-171", "medium", True,
                 "Server access logging is disabled on data buckets holding CUI.",
                 "NIST 800-171 3.3.1", "CloudFormation",
                 "Enable server access logging to a dedicated log bucket.",
                 "LoggingConfiguration: { DestinationBucketName: !Ref LogBucket }"),
            _gap("Public access", "FedRAMP High", "high", True,
                 "Account-level S3 Block Public Access is not fully enabled.",
                 "FedRAMP AC-3", "SCP",
                 "Deny disabling of Block Public Access org-wide.",
                 "\"Effect\":\"Deny\",\"Action\":\"s3:PutAccountPublicAccessBlock\""),
        ],
        "strengths": [
            _strength("Durability", "FedRAMP High",
                      "Eleven-nines durability with cross-region replication available for CDI.",
                      "FedRAMP CP-9"),
            _strength("Access control", "CMMC Level 3",
                      "Fine-grained IAM and bucket policies support least-privilege access to CUI.",
                      "CMMC L3 AC.L2-3.1.1"),
        ],
    },
    {
        "service": "AWS Lambda",
        "gaps": [
            _gap("Encryption", "CMMC Level 3", "medium", True,
                 "Environment variables are not encrypted with a customer-managed KMS key.",
                 "CMMC L3 SC.L2-3.13.11", "CloudFormation",
                 "Set KmsKeyArn on the function for env-var encryption.",
                 "KmsKeyArn: !GetAtt FunctionKey.Arn"),
            _gap("Network isolation", "NIST 800-171", "medium", True,
                 "Functions handling CUI run outside a VPC with no egress controls.",
                 "NIST 800-171 3.13.1", "CloudFormation",
                 "Attach the function to private subnets with restrictive SGs.",
                 "VpcConfig: { SubnetIds: [...], SecurityGroupIds: [...] }"),
        ],
        "strengths": [
            _strength("Patching", "FedRAMP High",
                      "Managed runtime removes OS-level patching burden for the CUI workload.",
                      "FedRAMP SI-2"),
        ],
    },
    {
        "service": "Amazon DynamoDB",
        "gaps": [
            _gap("Encryption", "CMMC Level 3", "medium", True,
                 "Table uses AWS-owned keys rather than a customer-managed CMK for CUI at rest.",
                 "CMMC L3 SC.L2-3.13.11", "CloudFormation",
                 "Set SSESpecification to KMS with a customer-managed key.",
                 "SSESpecification: { SSEEnabled: true, SSEType: KMS }"),
            _gap("Backup", "DFARS 7012", "low", True,
                 "Point-in-time recovery is disabled on the CDI table.",
                 "DFARS 252.204-7012(c)", "CloudFormation",
                 "Enable PITR on the table.",
                 "PointInTimeRecoverySpecification: { PointInTimeRecoveryEnabled: true }"),
        ],
        "strengths": [
            _strength("Availability", "FedRAMP High",
                      "Multi-AZ replication by default supports availability requirements for CDI.",
                      "FedRAMP CP-10"),
        ],
    },
    {
        "service": "Amazon EC2",
        "gaps": [
            _gap("Encryption", "CMMC Level 3", "high", True,
                 "EBS volumes are not encrypted by default in the CUI account.",
                 "CMMC L3 SC.L2-3.13.11", "Config Rule",
                 "Enable EBS encryption by default region-wide.",
                 "ec2-ebs-encryption-by-default"),
            _gap("Access", "ITAR", "high", True,
                 "No guarantee that instance operators are US persons for export-controlled workloads.",
                 "ITAR 120.15", "IAM",
                 "Gate instance access on a us-person permission boundary + SCP.",
                 "\"Condition\":{\"StringEquals\":{\"aws:PrincipalTag/usPerson\":\"true\"}}"),
        ],
        "strengths": [
            _strength("Isolation", "FedRAMP High",
                      "Nitro-based instances provide strong hardware-level tenant isolation.",
                      "FedRAMP SC-39"),
        ],
    },
    {
        "service": "Amazon VPC",
        "gaps": [
            _gap("Flow logging", "NIST 800-171", "medium", True,
                 "VPC Flow Logs are not enabled on subnets carrying CUI traffic.",
                 "NIST 800-171 3.3.1", "CloudFormation",
                 "Enable flow logs to CloudWatch Logs or S3.",
                 "Type: AWS::EC2::FlowLog"),
            _gap("Egress", "CMMC Level 3", "medium", True,
                 "No egress filtering; instances can reach arbitrary internet destinations.",
                 "CMMC L3 SC.L2-3.13.6", "CloudFormation",
                 "Route egress through a controlled NAT + firewall.",
                 "Type: AWS::NetworkFirewall::Firewall"),
        ],
        "strengths": [
            _strength("Segmentation", "FedRAMP High",
                      "Security groups and NACLs allow strong network segmentation of CDI enclaves.",
                      "FedRAMP SC-7"),
        ],
    },
    {
        "service": "Amazon RDS",
        "gaps": [
            _gap("Encryption", "CMMC Level 3", "high", True,
                 "RDS instance storage is not encrypted with a customer-managed CMK.",
                 "CMMC L3 SC.L2-3.13.11", "CloudFormation",
                 "Set StorageEncrypted with a KMS key on the instance.",
                 "StorageEncrypted: true, KmsKeyId: !Ref DbKey"),
            _gap("Audit logging", "DFARS 7012", "medium", True,
                 "Database audit logs are not exported for the required retention window.",
                 "DFARS 252.204-7012(c)", "CloudFormation",
                 "Enable log exports to CloudWatch Logs.",
                 "EnableCloudwatchLogsExports: [audit, error]"),
        ],
        "strengths": [
            _strength("Backup", "FedRAMP High",
                      "Automated backups and snapshots support contingency planning for CDI.",
                      "FedRAMP CP-9"),
        ],
    },
    {
        "service": "Amazon CloudWatch",
        "gaps": [
            _gap("Log encryption", "NIST 800-171", "medium", True,
                 "Log groups holding CUI-adjacent data are not encrypted with a CMK.",
                 "NIST 800-171 3.13.11", "CloudFormation",
                 "Associate a KMS key with the log group.",
                 "KmsKeyId: !GetAtt LogsKey.Arn"),
            _gap("Retention", "DFARS 7012", "low", True,
                 "Default log retention is shorter than the incident-reporting window requires.",
                 "DFARS 252.204-7012(c)", "CloudFormation",
                 "Set an explicit retention of at least 90 days.",
                 "RetentionInDays: 90"),
        ],
        "strengths": [
            _strength("Monitoring", "FedRAMP High",
                      "Metric filters and alarms provide continuous monitoring coverage.",
                      "FedRAMP SI-4"),
        ],
    },
    {
        "service": "Amazon SNS",
        "gaps": [
            _gap("Encryption", "CMMC Level 3", "medium", True,
                 "Topics carrying CUI notifications are not encrypted with a CMK at rest.",
                 "CMMC L3 SC.L2-3.13.11", "CloudFormation",
                 "Set KmsMasterKeyId on the topic.",
                 "KmsMasterKeyId: !Ref TopicKey"),
            _gap("Access", "FedRAMP High", "medium", True,
                 "Topic policy allows publish from broader principals than required.",
                 "FedRAMP AC-6", "IAM",
                 "Scope the topic policy to specific publisher roles.",
                 "\"Principal\":{\"AWS\":\"arn:aws:iam::ACCT:role/Publisher\"}"),
        ],
        "strengths": [
            _strength("Delivery", "FedRAMP High",
                      "Supports encrypted HTTPS delivery and dead-letter queues for reliability.",
                      "FedRAMP SC-8"),
        ],
    },
    # The one hard-stop: AWS Outposts fails on ITAR/CMMC physical-access
    # controls that a contractor-facility rack cannot satisfy — no config
    # fixes it, so the critical gaps are NOT mitigatable => FAIL.
    {
        "service": "AWS Outposts",
        "gaps": [
            _gap("Physical access", "ITAR", "critical", False,
                 "Outposts hardware sits in a contractor facility that cannot guarantee US-person-only physical access to export-controlled data.",
                 "ITAR 120.15 / 127.1", None, None, None,
                 hardstop="Physical custody of the rack is at the contractor site; ITAR US-person physical-access control cannot be enforced by configuration."),
            _gap("Physical protection", "CMMC Level 3", "critical", False,
                 "CMMC physical-protection controls require facility controls the Outposts location does not provide for CUI hardware.",
                 "CMMC L3 PE.L2-3.10.1", None, None, None,
                 hardstop="The hosting facility does not meet the physical-protection baseline; no AWS-side configuration remediates a facility control."),
        ],
        "strengths": [
            _strength("Local processing", "FedRAMP High",
                      "Provides low-latency local compute for data that must remain on-premises.",
                      "FedRAMP SC-7"),
        ],
    },
]


def _severity_counts(gaps: list[dict]) -> dict:
    crit = sum(1 for g in gaps if g["severity"]["S"] == "critical")
    return {"critical": crit}


def _derive_verdict(gaps: list[dict]) -> str:
    """Mirror computeComplianceVerdict in dynamo-client.ts."""
    if not gaps:
        return "PASS"
    for g in gaps:
        sev = g["severity"]["S"]
        mit = g["isMitigatable"]["BOOL"]
        if sev in ("critical", "high") and not mit:
            return "FAIL"
    return "PARTIAL"


def _framework_verdicts(gaps: list[dict]) -> list[dict]:
    """One traffic-light row per framework that appears in the gaps."""
    rows = []
    by_fw: dict[str, list[dict]] = {}
    for g in gaps:
        by_fw.setdefault(g["framework"]["S"], []).append(g)
    for fw, fw_gaps in by_fw.items():
        hard = sum(
            1 for g in fw_gaps
            if not g["isMitigatable"]["BOOL"]
            and g["severity"]["S"] in ("critical", "high")
        )
        mit = len(fw_gaps) - hard
        if hard > 0:
            verdict = "not_approved"
        elif mit > 0:
            verdict = "conditionally_approved"
        else:
            verdict = "approved"
        rows.append({
            "framework": S(fw),
            "verdict": S(verdict),
            "gapCount": N(len(fw_gaps)),
            "mitigatableCount": N(mit),
            "hardStopCount": N(hard),
            "summary": S(
                f"{len(fw_gaps)} gap(s) identified for {fw}; "
                f"{mit} mitigatable via configuration, {hard} hard stop(s)."
            ),
        })
    return rows


def _analysis(ev: dict) -> dict:
    """Build the schema-valid AnalysisOutput MAP for an evaluation."""
    gaps = ev["gaps"]
    strengths = ev["strengths"]
    return M({
        "frameworkVerdicts": L([M(r) for r in _framework_verdicts(gaps)]),
        "gaps": L([M(g) for g in gaps]),
        "strengths": L([M(s) for s in strengths]),
        "costOptimizations": L([
            M({
                "recommendation": S(
                    "Consolidate the KMS customer-managed keys across "
                    "services to reduce per-key cost and simplify rotation."
                ),
                "estimatedSavings": S("~$30/month per removed redundant CMK"),
                "implementationComplexity": S("low"),
            }),
        ]),
        "roiAnalysis": M({
            "remediationCost": S("~16 engineer-hours to apply all mitigatable controls"),
            "riskReduction": S("Removes the identified CUI exposure paths for this service"),
            "productivityGains": S("Reusable IaC snippets shorten the next service's review"),
            "timeToValue": S("Configuration changes deployable within one sprint"),
        }),
        "frameworkOverlap": L([
            M({
                "requirement": S("Encryption of CUI at rest with a customer-managed key"),
                "frameworks": LS(["CMMC Level 3", "NIST 800-171", "FedRAMP High"]),
                "sharedImplementation": S(
                    "A single customer-managed KMS key policy satisfies the "
                    "at-rest encryption control across all three frameworks."
                ),
            }),
        ]),
        "remediationSteps": L([
            M({
                "step": N(1),
                "action": S("Apply the customer-managed KMS encryption controls flagged as high severity."),
                "priority": S("immediate"),
                "estimatedEffort": S("1-2 days"),
            }),
            M({
                "step": N(2),
                "action": S("Enable the logging and monitoring controls for the required retention window."),
                "priority": S("short-term"),
                "estimatedEffort": S("2-3 days"),
            }),
        ]),
    })


def _policy_records(created: datetime.datetime) -> list[dict]:
    """Framework docs seeded into the POLICY partition (this is what both
    the policy list AND the framework list read — see the frameworks
    gotcha in dynamo-client.listFrameworks)."""
    records = []
    for i, (slug, name, ftype, desc, controls) in enumerate(FRAMEWORKS):
        ts = _iso(created + datetime.timedelta(minutes=i))
        pid = _stable_id("policy", slug)
        records.append({
            "PK": S(f"POLICY#{pid}"),
            "SK": S("METADATA"),
            "GSI1PK": S("POLICY"),
            "GSI1SK": S(f"META#{ts}"),
            "id": S(pid),
            "name": S(name),
            "s3Key": S(f"policies/compliance-frameworks/{slug}.md"),
            "frameworkType": S(ftype),
            "framework": S(ftype),
            "version": S("1.0"),
            "description": S(desc),
            "controlCount": N(controls),
            "tags": LS([ftype]),
            "families": LS([ftype]),
            "fileSize": N(2048),
            "uploadedBy": S(SEED_USER_LABEL),
            "uploadDate": S(ts),
            "createdAt": S(ts),
            "updatedAt": S(ts),
        })
    return records


def _evaluation_records(created: datetime.datetime) -> list[dict]:
    records = []
    policy_ids = [_stable_id("policy", f[0]) for f in FRAMEWORKS]
    for i, ev in enumerate(EVALUATIONS):
        eval_ts = created + datetime.timedelta(days=i, hours=1)
        ts = _iso(eval_ts)
        done_ts = _iso(eval_ts + datetime.timedelta(minutes=2))
        eid = _stable_id("eval", ev["service"])
        gaps = ev["gaps"]
        verdict = _derive_verdict(gaps)
        crit = _severity_counts(gaps)["critical"]

        # METADATA
        records.append({
            "PK": S(f"EVALUATION#{eid}"),
            "SK": S("METADATA"),
            "GSI1PK": S("EVALUATION"),
            "GSI1SK": S(f"META#{ts}"),
            "evaluationId": S(eid),
            "userId": S(SEED_USER_ID),
            "serviceName": S(ev["service"]),
            "policyIds": LS(policy_ids),
            "status": S("complete"),
            "currentStage": S("completed"),
            "createdAt": S(ts),
            "updatedAt": S(done_ts),
            "completedAt": S(done_ts),
            "complianceVerdict": S(verdict),
            "gapCount": N(len(gaps)),
            "strengthCount": N(len(ev["strengths"])),
            "criticalCount": N(crit),
        })
        # RESULTS (analysis under `results`)
        records.append({
            "PK": S(f"EVALUATION#{eid}"),
            "SK": S("RESULTS"),
            "evaluationId": S(eid),
            "results": _analysis(ev),
            "completedAt": S(done_ts),
        })
        # AUDIT entry for the completion
        audit_ts = done_ts
        records.append({
            "PK": S(f"AUDIT#{audit_ts}"),
            "SK": S(SEED_USER_ID),
            "GSI1PK": S("AUDIT"),
            "GSI1SK": S(f"META#{audit_ts}"),
            "userId": S(SEED_USER_ID),
            "action": S("evaluation_completed"),
            "timestamp": S(audit_ts),
            "serviceName": S(ev["service"]),
            "evaluationId": S(eid),
            "policyDocumentsUsed": LS([f[2] for f in FRAMEWORKS]),
            "resultSummary": S(
                f"{len(gaps)} gaps, {len(ev['strengths'])} strengths "
                f"({verdict})"
            ),
        })
    return records


def build_pace_items() -> list[dict]:
    """All PACE DynamoDB items (policies + evaluations + audit)."""
    return _policy_records(_BASE) + _evaluation_records(_BASE)


def build_architect_items() -> list[dict]:
    """Sample ArchitectIQ workload requests (REQ#{id}/METADATA).

    Kept deliberately small: two fictional, domain-themed workloads so the
    ArchitectIQ "previous workloads" list is not empty when sample data is
    loaded. Schema mirrors submit_workload/index.py (REQ# + METADATA).
    """
    items = []
    workloads = [
        {
            "title": "CUI document-processing REST API",
            "description": (
                "A public-facing REST API for processing CUI documents, "
                "~1M requests/month, needs a relational database and file "
                "storage, must meet CMMC Level 3."
            ),
            "status": "complete",
        },
        {
            "title": "Hybrid citizen-services platform",
            "description": (
                "A hybrid GovCloud + on-premises citizen-services platform "
                "handling CUI, with a portion of processing required to stay "
                "on-premises for data-residency reasons."
            ),
            "status": "complete",
        },
    ]
    for i, w in enumerate(workloads):
        ts = _iso(_BASE + datetime.timedelta(days=i))
        rid = _stable_id("req", w["title"])
        items.append({
            "PK": S(f"REQ#{rid}"),
            "SK": S("METADATA"),
            "GSI1PK": S("REQ"),
            "GSI1SK": S(f"META#{ts}"),
            "requestId": S(rid),
            "requestedBy": S(SEED_USER_ID),
            "title": S(w["title"]),
            "workloadDescription": S(w["description"]),
            "status": S(w["status"]),
            "createdAt": S(ts),
            "updatedAt": S(ts),
        })
    return items


if __name__ == "__main__":
    import json
    pace = build_pace_items()
    arch = build_architect_items()
    print(f"PACE items:      {len(pace)}")
    print(f"Architect items: {len(arch)}")
    # Quick self-check: verdict distribution
    from collections import Counter
    verdicts = Counter(
        it["complianceVerdict"]["S"]
        for it in pace
        if it["SK"]["S"] == "METADATA" and "complianceVerdict" in it
    )
    print("Verdicts:", dict(verdicts))
    print(json.dumps({"sample_eval_meta": next(
        it for it in pace
        if it["SK"]["S"] == "METADATA" and it["PK"]["S"].startswith("EVALUATION")
    )}, indent=2)[:800])
