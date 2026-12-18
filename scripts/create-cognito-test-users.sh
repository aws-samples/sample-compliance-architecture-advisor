#!/usr/bin/env bash
# Create the two Cognito identities needed to validate PACE separation of duties.
# Passwords are prompted without terminal echo and are never written to disk.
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

POOL=$(aws cloudformation describe-stacks \
  --region "$REGION" \
  --stack-name ForgeShared \
  --query "Stacks[0].Outputs[?OutputKey=='UserPoolId'].OutputValue" \
  --output text)
if [[ -z $POOL || $POOL == "None" ]]; then
  echo "ERROR: could not resolve ForgeShared.UserPoolId" >&2
  exit 1
fi

prompt_password() {
  local label=$1 first second
  while true; do
    read -r -s -p "$label password: " first
    echo
    read -r -s -p "Confirm $label password: " second
    echo
    if [[ -z $first ]]; then
      echo "Password cannot be empty." >&2
    elif [[ $first != "$second" ]]; then
      echo "Passwords did not match; try again." >&2
    else
      REPLY=$first
      return
    fi
  done
}

ensure_user() {
  local username=$1 group=$2 opposite=$3 password=$4 temporary
  if ! aws cognito-idp admin-get-user \
      --region "$REGION" --user-pool-id "$POOL" --username "$username" \
      >/dev/null 2>&1; then
    temporary=$(python3 -c 'import secrets,string; a=string.ascii_letters+string.digits+"!@#$%^&*"; print("A1!"+"".join(secrets.choice(a) for _ in range(21)))')
    aws cognito-idp admin-create-user \
      --region "$REGION" --user-pool-id "$POOL" --username "$username" \
      --temporary-password "$temporary" --message-action SUPPRESS >/dev/null
    unset temporary
  fi

  aws cognito-idp admin-set-user-password \
    --region "$REGION" --user-pool-id "$POOL" --username "$username" \
    --password "$password" --permanent
  aws cognito-idp admin-add-user-to-group \
    --region "$REGION" --user-pool-id "$POOL" --username "$username" \
    --group-name "$group"
  aws cognito-idp admin-remove-user-from-group \
    --region "$REGION" --user-pool-id "$POOL" --username "$username" \
    --group-name "$opposite"
}

printf 'User pool: %s\n' "$POOL"
prompt_password "forge-runner"
RUNNER_PASSWORD=$REPLY
prompt_password "forge-reviewer"
REVIEWER_PASSWORD=$REPLY

ensure_user forge-runner forge-pace-admin forge-pace-reviewer "$RUNNER_PASSWORD"
ensure_user forge-reviewer forge-pace-reviewer forge-pace-admin "$REVIEWER_PASSWORD"
unset RUNNER_PASSWORD REVIEWER_PASSWORD REPLY

echo "Created/updated forge-runner and forge-reviewer with isolated groups."
echo "Open the deployed /evaluate/ URL in separate browser contexts."
