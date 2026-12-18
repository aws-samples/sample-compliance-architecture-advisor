#!/usr/bin/env bash
# Upload local policies/ tree to the shared PolicyBucket. Re-runs are safe;
# existing files are overwritten and stale objects are deleted.
#
# Usage: scripts/sync-policies.sh
set -euo pipefail

ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"

BUCKET=$(
  aws cloudformation describe-stacks --stack-name ForgeShared \
    --query "Stacks[0].Outputs[?OutputKey=='PolicyBucketName'].OutputValue" \
    --output text
)
if [[ -z "${BUCKET}" || "${BUCKET}" == "None" ]]; then
  echo "ERROR: could not resolve PolicyBucketName from ForgeShared"
  exit 1
fi

# Don't blow away PACE-written validated-services/ from local empty dir.
aws s3 sync "$ROOT/policies" "s3://$BUCKET/" \
  --exclude "validated-services/*"

echo "Synced $ROOT/policies → s3://$BUCKET/"
