#!/usr/bin/env bash
# FORGE self-serve installer — one command to stand up the whole platform
# in the current AWS account, no public S3.
#
# This deploys the ForgeInstaller stack, which runs an in-account
# CodeBuild that builds and deploys all of FORGE (5 stacks + both UIs).
# When the installer stack reaches CREATE_COMPLETE, FORGE is live; read
# the ForgeFrontend DistributionUrl output for the URL.
#
# Usage:
#   scripts/install-sandbox.sh              # deploy empty
#   scripts/install-sandbox.sh --seed       # deploy + load sample data
#
# Prereqs: AWS credentials for the target account, Node 22, Python 3.12
# with the infra venv, AWS CDK 2.x, and Bedrock model access enabled for
# us.anthropic.claude-sonnet-4-6.
set -euo pipefail

SEED="no"
[[ "${1:-}" == "--seed" ]] && SEED="yes"

ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
cd "$ROOT/infra"

export CDK_DEFAULT_REGION="${AWS_REGION:-us-east-1}"
export CDK_DEFAULT_ACCOUNT="${CDK_DEFAULT_ACCOUNT:-$(aws sts get-caller-identity --query Account --output text)}"

echo "==> Account ${CDK_DEFAULT_ACCOUNT} region ${CDK_DEFAULT_REGION} seed=${SEED}"
echo "==> Ensuring CDK is bootstrapped"
cdk bootstrap "aws://${CDK_DEFAULT_ACCOUNT}/${CDK_DEFAULT_REGION}" \
  --app "python3 installer_app.py"

echo "==> Deploying ForgeInstaller (this triggers the in-account build)"
cdk --app "python3 installer_app.py" deploy ForgeInstaller \
  --require-approval never \
  --parameters "SeedSampleData=${SEED}"

echo
echo "==> Installer stack deployed. FORGE is building in CodeBuild."
echo "    Watch: CloudWatch log group from the InstallerLogGroup output."
echo "    When done, read ForgeFrontend.DistributionUrl for the live URL:"
echo "      aws cloudformation describe-stacks --stack-name ForgeFrontend \\"
echo "        --query \"Stacks[0].Outputs[?OutputKey=='DistributionUrl'].OutputValue\" --output text"
