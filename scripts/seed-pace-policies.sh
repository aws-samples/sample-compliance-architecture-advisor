#!/usr/bin/env bash
# Seed PACE's policy registry with the local framework documents in
# policies/compliance-frameworks/ and policies/security/.
#
# PACE's create-policy Lambda expects a DynamoDB record with shape:
#   PK     = POLICY#<uuid>
#   SK     = METADATA
#   GSI1PK = POLICY
#   GSI1SK = META#<iso8601>
#   id, name, s3Key, frameworkType, version, tags, fileSize,
#   uploadedBy, uploadDate, updatedAt
# plus the file body at s3://{policy-bucket}/{s3Key}.
#
# This script uploads each markdown doc and writes the matching DDB
# record so PACE's "List Policies" returns them and the evaluation
# Lambda can iterate them. Re-runs are safe: DDB items are PutItem'd
# (no merge), but the s3Key is deterministic so S3 overwrites cleanly.
#
# Usage: scripts/seed-pace-policies.sh [--region us-east-1]
set -euo pipefail

REGION="${AWS_REGION:-us-east-1}"
while [[ $# -gt 0 ]]; do
  case "$1" in
    --region)
      [[ $# -ge 2 ]] || { echo "ERROR: --region requires a value" >&2; exit 2; }
      REGION="$2"
      shift 2
      ;;
    *)
      echo "ERROR: unknown argument: $1" >&2
      exit 2
      ;;
  esac
done
if [[ ! $REGION =~ ^[a-z]{2}(-[a-z]+)+-[0-9]+$ ]]; then
  echo "ERROR: invalid AWS Region: $REGION" >&2
  exit 2
fi
ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"

cfn_output() {
  aws cloudformation describe-stacks \
    --region "$REGION" \
    --stack-name "$1" \
    --query "Stacks[0].Outputs[?OutputKey=='$2'].OutputValue" \
    --output text 2>/dev/null || true
}

TABLE=$(cfn_output ForgeShared TableName)
BUCKET=$(cfn_output ForgeShared PolicyBucketName)

# `--output text` yields "" when the query matches nothing and the literal
# "None" when the output value is null. deploy.sh and sync-policies.sh both
# guard against "None"; this script only guarded against "" — so a null
# output would have been used as a real table/bucket name.
if [[ -z "$TABLE" || "$TABLE" == "None" || -z "$BUCKET" || "$BUCKET" == "None" ]]; then
  echo "ERROR: could not resolve TableName / PolicyBucketName from ForgeShared" >&2
  echo "       TableName=${TABLE:-<empty>}  PolicyBucketName=${BUCKET:-<empty>}" >&2
  exit 1
fi

echo "Table:  $TABLE"
echo "Bucket: $BUCKET"
echo

# Map filename → display metadata. Each line is:
#   <relative-path>|<framework type>|<display name>
SEED_LIST=$(cat <<'EOF'
compliance-frameworks/cmmc-level-3.md|CMMC Level 3|CMMC 2.0 Level 3 — DoD CUI safeguarding
compliance-frameworks/fedramp-high.md|FedRAMP High|FedRAMP High (NIST 800-53 Rev 5)
compliance-frameworks/nist-800-171.md|NIST 800-171|NIST SP 800-171 Rev 3 — CUI in non-federal systems
compliance-frameworks/itar.md|ITAR|ITAR / EAR — Export Control
compliance-frameworks/dfars-7012.md|DFARS 7012|DFARS 252.204-7012 — Safeguarding CDI
security/data-classification.md|Internal|Data Classification & Handling
security/incident-response.md|Internal|Cloud Incident Response
security/zero-trust.md|Internal|Zero Trust Architecture (DoD ZT v2.0)
security/export-control-tagging.md|ITAR|Export-Control Tagging & Access Control
EOF
)

UPLOADED_BY="seed-script"
ts=$(python3 -c 'import datetime; print(datetime.datetime.now(datetime.timezone.utc).isoformat().replace("+00:00","Z"))')

count=0
while IFS='|' read -r relpath framework name; do
  [[ -z "$relpath" ]] && continue
  src="$ROOT/policies/$relpath"
  if [[ ! -f "$src" ]]; then
    echo "SKIP: $relpath (file not found)"
    continue
  fi

  slug=$(basename "$relpath" .md)
  s3key="policies/seeded/${slug}.md"
  size=$(wc -c < "$src")

  # Build the deterministic id AND the DynamoDB item in ONE python3 pass.
  # Every value crosses the boundary as an argv element and is serialized
  # with json.dumps, so a name/path containing a quote, a backslash, or a
  # '$' can neither corrupt the JSON nor be evaluated as Python or shell.
  # Emits: line 1 = id, line 2 = the item JSON (json.dumps is newline-free).
  seeded=$(python3 - "$relpath" "$name" "$s3key" "$framework" "$ts" "$size" "$UPLOADED_BY" <<'PY'
import hashlib, json, sys, uuid

relpath, name, s3key, framework, ts, size, uploaded_by = sys.argv[1:8]

# Non-security digest: sha1 is used only to derive a stable UUID from the
# path so re-runs replace instead of duplicating. usedforsecurity=False
# marks that intent (bandit B324).
pid = str(uuid.UUID(bytes=hashlib.sha1(
    relpath.encode("utf-8"), usedforsecurity=False).digest()[:16]))

item = {
    "PK":            {"S": f"POLICY#{pid}"},
    "SK":            {"S": "METADATA"},
    "GSI1PK":        {"S": "POLICY"},
    "GSI1SK":        {"S": f"META#{ts}"},
    "id":            {"S": pid},
    "name":          {"S": name},
    "s3Key":         {"S": s3key},
    "frameworkType": {"S": framework},
    "framework":     {"S": framework},
    "version":       {"S": "1.0"},
    "tags":          {"L": []},
    "fileSize":      {"N": str(int(size))},
    "uploadedBy":    {"S": uploaded_by},
    "uploadDate":    {"S": ts},
    "createdAt":     {"S": ts},
    "updatedAt":     {"S": ts},
}

print(pid)
print(json.dumps(item))
PY
)
  id=$(printf '%s\n' "$seeded" | head -n 1)
  item=$(printf '%s\n' "$seeded" | tail -n +2)

  echo "Seeding $relpath  →  POLICY#$id"
  aws s3 cp "$src" "s3://$BUCKET/$s3key" \
    --content-type "text/markdown" --region "$REGION" >/dev/null

  aws dynamodb put-item \
    --region "$REGION" \
    --table-name "$TABLE" \
    --item "$item"
  count=$((count + 1))
done <<< "$SEED_LIST"

echo
echo "Seeded $count policy documents into PACE."
echo "Visit /evaluate/ → Dashboard to see them."
