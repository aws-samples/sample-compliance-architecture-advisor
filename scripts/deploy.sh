#!/usr/bin/env bash
# FORGE end-to-end deploy:
#   1. Build PACE TypeScript Lambdas (esbuild → backend/pace/dist/*)
#   2. cdk deploy --all (must run before frontend builds so we can read
#      Cognito UserPool IDs out of CFN outputs and bake them into the UI bundle)
#   3. Build PACE UI + Architect UI (vite, with Cognito env vars)
#   4. Upload built UIs + landing page to the FrontendBucket
#
# Usage: scripts/deploy.sh [config]   (default: commercial)
set -euo pipefail

CONFIG="${1:-commercial}"
# CONFIG comes from argv and is used two ways: as a `cdk --context` value
# and to build the path infra/deployments/<CONFIG>.yaml. Constrain it to a
# safe charset so it cannot traverse directories or smuggle syntax into a
# downstream interpreter. Reject before anything is built or deployed.
if [[ ! $CONFIG =~ ^[A-Za-z0-9._-]+$ ]]; then
  echo "ERROR: invalid config name '$CONFIG'" >&2
  echo "       allowed characters: letters, digits, '.', '_', '-'" >&2
  exit 1
fi

ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
cd "$ROOT"

DEPLOY_CONFIG="infra/deployments/$CONFIG.yaml"
# Fail loudly on a typo'd config name instead of deploying and only then
# silently falling back to the default auth provider in step 3.
if [[ ! -f $DEPLOY_CONFIG ]]; then
  echo "ERROR: no such deployment config: $DEPLOY_CONFIG" >&2
  echo "       available:" >&2
  for f in infra/deployments/*.yaml; do
    [[ -f $f ]] && echo "         $(basename "$f" .yaml)" >&2
  done
  exit 1
fi

cfn_output() {
  # cfn_output STACK KEY → value, or empty string if not present.
  # Disable pipefail locally so the helper survives empty results under set -e.
  local val
  val=$(aws cloudformation describe-stacks --stack-name "$1" \
        --query "Stacks[0].Outputs[?OutputKey=='$2'].OutputValue" \
        --output text 2>/dev/null) || val=""
  printf '%s' "${val//$'\r'/}"
}

echo "==> [1/4] Building PACE backend (Node 22 / esbuild)"
(
  cd backend/pace
  npm ci --no-audit --no-fund
  npm run build
)

echo "==> [2/4] cdk deploy --all --context config=$CONFIG"
(
  cd infra
  cdk deploy --all --require-approval never --context config="$CONFIG"
)

echo "==> [3/4] Reading CFN outputs for frontend env vars"
USER_POOL_ID=$(cfn_output ForgeShared UserPoolId)
APP_CLIENT_ID=$(cfn_output ForgeShared AppClientId)
DISTRIBUTION_URL=$(cfn_output ForgeFrontend DistributionUrl)
# HostedUiUrl only exists for the identity-center provider; empty otherwise.
HOSTED_UI_URL=$(cfn_output ForgeShared HostedUiUrl)
# Auth provider is read straight from the deployment config so the SPA
# renders the right sign-in (password form vs. SSO redirect button).
# The path crosses into python as an argv element, never interpolated into
# the source string — so no config name can be evaluated as Python.
AUTH_PROVIDER=$(
  python3 -c 'import sys, yaml
cfg = yaml.safe_load(open(sys.argv[1])) or {}
print((cfg.get("auth") or {}).get("provider", "ldap"))' "$DEPLOY_CONFIG" \
  2>/dev/null || echo ldap
)

if [[ -z "$USER_POOL_ID" || "$USER_POOL_ID" == "None" ]]; then
  echo "ERROR: ForgeShared.UserPoolId is empty — did the deploy succeed?"
  exit 1
fi

echo "    UserPoolId:  $USER_POOL_ID"
echo "    AppClientId: $APP_CLIENT_ID"
echo "    Distribution: $DISTRIBUTION_URL"
echo "    AuthProvider: $AUTH_PROVIDER"
echo "    HostedUiUrl:  ${HOSTED_UI_URL:-(none)}"

echo "==> [3.5/4] Building frontends (vite)"
for ui in pace-ui architect-ui; do
  (
    cd "frontend/$ui"
    npm ci --no-audit --no-fund
    # Same-origin API calls use an explicit sentinel. An empty process
    # variable allows Vite to reload a stale VITE_API_URL from a local .env.
    # The application resolves this sentinel back to an empty base URL.
    # Cognito IDs are now fetched at runtime via /api/config — no longer
    # injected at build time. Only VITE_AUTH_PROVIDER is kept so the
    # sign-in page can render the correct UI before the fetch completes.
    VITE_API_URL="__SAME_ORIGIN__" \
    VITE_AUTH_PROVIDER="$AUTH_PROVIDER" \
      npm run build
  )
done

echo "==> [4/4] Syncing built UIs to FrontendBucket"
BUCKET=$(cfn_output ForgeFrontend FrontendBucketName)
if [[ -z "${BUCKET}" || "${BUCKET}" == "None" ]]; then
  echo "ERROR: could not resolve FrontendBucketName from ForgeFrontend stack"
  exit 1
fi

aws s3 sync frontend/pace-ui/dist "s3://$BUCKET/evaluate" --delete
aws s3 sync frontend/architect-ui/dist "s3://$BUCKET/architect" --delete

# Landing page is a single static index.html — no build step.
if [[ -f frontend/landing/index.html ]]; then
  aws s3 cp frontend/landing/index.html "s3://$BUCKET/landing/index.html" \
    --content-type "text/html"
fi

# Invalidate CloudFront so the new bundles are served immediately.
#
# Resolved via the stack's own resources, NOT `cloudfront list-distributions`.
# The old lookup filtered on Aliases/Comment == 'ForgeFrontend', but a CFN
# stack name is neither a CloudFront alias nor its comment, so it always
# matched nothing and silently fell through to this same call.
DIST_ID=$(
  aws cloudformation describe-stack-resources --stack-name ForgeFrontend \
    --query "StackResources[?ResourceType=='AWS::CloudFront::Distribution'].PhysicalResourceId | [0]" \
    --output text 2>/dev/null || true
)
if [[ -n "${DIST_ID:-}" && "$DIST_ID" != "None" ]]; then
  echo "==> Invalidating CloudFront distribution $DIST_ID"
  aws cloudfront create-invalidation --distribution-id "$DIST_ID" --paths '/*' >/dev/null
fi

echo "==> Done. Visit: $DISTRIBUTION_URL"
