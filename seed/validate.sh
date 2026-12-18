#!/usr/bin/env bash
# Validate the generated seed fixtures against the REAL PACE Zod schema.
#
# Regenerates the fixtures, bundles the analysis schema from TypeScript
# using the PACE package's own esbuild + zod, then checks every seeded
# EVALUATION RESULTS payload with AnalysisOutputSchema.safeParse.
#
# Usage: seed/validate.sh
set -euo pipefail

ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
cd "$ROOT"

echo "==> Regenerating fixtures"
python3 seed/generate.py

mkdir -p seed/generated

echo "==> Bundling analysis schema (esbuild + zod from backend/pace)"
if [[ ! -d backend/pace/node_modules ]]; then
  (cd backend/pace && npm install --no-audit --no-fund)
fi
backend/pace/node_modules/.bin/esbuild \
  backend/pace/src/lib/analysis-schema.ts \
  --bundle --format=esm --platform=node \
  --outfile=seed/generated/analysis-schema.bundle.mjs

echo "==> Validating RESULTS payloads against AnalysisOutputSchema"
node seed/validate_analysis.mjs
