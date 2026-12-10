# FORGE Authentication

The public FORGE sample uses administrator-created Amazon Cognito users. It has no Active Directory, LDAP, VPC, or external identity-provider dependency.

Amazon API Gateway verifies Cognito JWTs. Lambda handlers enforce action-level authorization from verified `cognito:groups` claims. Browser-side role checks only control what the UI displays. They do not grant permission.

## Roles and separation of duties

| Cognito group | Server-side permissions |
|---|---|
| `forge-internal` | ArchitectIQ internal access, including the admin request list that shows every user's requests. Assign only to trusted operators. |
| `forge-customer` | ArchitectIQ customer access. Members see only their own requests. |
| `forge-pace-admin` | Create policies and run or manage PACE evaluations |
| `forge-pace-reviewer` | Read review records, adjudicate findings, add notes, send back, override, approve, and export audit evidence |

PACE separates the runner and reviewer roles. A user who runs an evaluation cannot approve that evaluation. Assign `forge-pace-admin` and `forge-pace-reviewer` to different people for testing and production use.

A missing group claim fails closed. Review and approval handlers also verify the reviewer group after API Gateway validates the token.

## Cognito clean-account setup

Deploy with the supplied `sandbox` configuration:

```bash
export AWS_REGION=us-east-1 AWS_DEFAULT_REGION=us-east-1
source .venv/bin/activate
ACCOUNT_ID=$(aws sts get-caller-identity --query Account --output text)
cdk bootstrap "aws://${ACCOUNT_ID}/${AWS_REGION}"
scripts/deploy.sh sandbox
```

Resolve the user-pool ID:

```bash
POOL=$(aws cloudformation describe-stacks \
  --region "$AWS_REGION" \
  --stack-name ForgeShared \
  --query "Stacks[0].Outputs[?OutputKey=='UserPoolId'].OutputValue" \
  --output text)
printf 'User pool: %s\n' "$POOL"
```

Create separate runner and reviewer users with the interactive helper:

```bash
scripts/create-cognito-test-users.sh --region "$AWS_REGION"
```

The helper prompts for passwords without terminal echo, creates `forge-runner` and `forge-reviewer` when absent, and assigns only `forge-pace-admin` to the runner and only `forge-pace-reviewer` to the reviewer. It removes the opposite role to preserve separation of duties.

Do not put passwords in commands, scripts, source files, terminal history, or deployment outputs. Use separate browser contexts for runner and reviewer testing.

## Expected authorization behavior

| Action | Runner | Reviewer | Anonymous |
|---|---:|---:|---:|
| Enter PACE | Yes | Yes | No |
| Create or upload a policy | Yes | No | No |
| Run an evaluation | Yes | No | No |
| Read an evaluation review | No | Yes | No |
| Change a finding disposition | No | Yes | No |
| Approve and publish | No | Yes, except their own evaluation | No |
| Export the adjudication audit trail | No | Yes | No |

Protected API routes return `401` without a valid JWT. An authenticated caller with the wrong role receives `403`.

## First evaluation

Register the included fictional policy fixtures:

```bash
scripts/seed-pace-policies.sh
```

Then:

1. Sign in as `forge-runner` and start an evaluation.
2. Confirm the runner cannot open or mutate the review surface.
3. Sign in separately as `forge-reviewer`.
4. Review every finding and resolve all follow-up flags. **Confirm** keeps a valid finding open and sends it to remediation. **Accept Risk** requires a justification, authority reference, and future expiry. It records tolerated risk but leaves the unmet requirement in the compliance verdict and receives no generated remediation.
5. Confirm the reviewer cannot start a new evaluation.
6. Approve the runner's evaluation.
7. Download the audit trail and verify the runner identity and assessment lifecycle, reviewer and approver identities, timestamps, raw verdict, adjusted verdict, and final review status.
