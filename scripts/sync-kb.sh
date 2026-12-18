#!/usr/bin/env bash
# Trigger a Bedrock KB ingestion job for every data source so the index
# picks up the latest objects under policies/.
#
# Usage: scripts/sync-kb.sh <kb-id>
set -euo pipefail

KB_ID="${1:-}"
if [[ -z "$KB_ID" ]]; then
  echo "Usage: $0 <knowledge-base-id>"
  exit 1
fi

DATA_SOURCES=$(
  aws bedrock-agent list-data-sources --knowledge-base-id "$KB_ID" \
    --query 'dataSourceSummaries[].dataSourceId' --output text
)

# An empty result is a failure, not a no-op. Without this the loop below
# runs zero times and the script still prints a success line and exits 0 —
# so a wrong KB id, a KB with no data sources, or a --query that matches
# nothing all look identical to a successful sync.
# `--output text` yields "" for an empty list and "None" for a null.
if [[ -z "${DATA_SOURCES// /}" || "$DATA_SOURCES" == "None" ]]; then
  echo "ERROR: no data sources found for knowledge base '$KB_ID'." >&2
  echo "       Nothing was ingested. Check that the KB id is correct and that" >&2
  echo "       it has at least one data source:" >&2
  echo "         aws bedrock-agent list-data-sources --knowledge-base-id $KB_ID" >&2
  exit 1
fi

# Count before the loop. `wc -w` pads its output on BSD/macOS, so count by
# expanding into positional params instead of parsing wc.
# shellcheck disable=SC2086
set -- $DATA_SOURCES
ds_count=$#

for ds in "$@"; do
  echo "Starting ingestion for data source $ds"
  aws bedrock-agent start-ingestion-job \
    --knowledge-base-id "$KB_ID" \
    --data-source-id "$ds" \
    --description "manual sync via sync-kb.sh"
done

echo "Triggered ingestion for $ds_count data source(s)."
