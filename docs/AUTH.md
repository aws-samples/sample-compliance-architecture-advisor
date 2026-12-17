# FORGE Authentication

The public FORGE sample uses administrator-created Amazon Cognito users. It has no Active Directory, LDAP, VPC, or external identity-provider dependency.

Amazon API Gateway verifies Cognito JWTs. Lambda handlers enforce action-level authorization from verified `cognito:groups` claims. Browser-side role checks only control what the UI displays. They do not grant permission.

## Roles and separation of duties

| Cognito group | Server-side permissions |
|---|---|
| `forge-internal` | ArchitectIQ internal access, including the admin request list and read access to every user's requests. Assign only to trusted operators. |
| `forge-customer` | ArchitectIQ customer access. Members see only their own requests. |
| `forge-pace-admin` | Create and upload policies, start PACE evaluations, and read the audit list. Has no access to other users' ArchitectIQ requests. |
| `forge-pace-reviewer` | Read review records, adjudicate findings, add notes, send back, override, approve, export audit evidence, and read the audit list |

PACE separates the runner and reviewer roles. A user who runs an evaluation cannot approve that evaluation. Assign `forge-pace-admin` and `forge-pace-reviewer` to different people for testing and production use.

A missing group claim fails closed. Review and approval handlers also verify the reviewer group after API Gateway validates the token.

## PACE shared workspace model

PACE read routes accept any authenticated user in the Cognito user pool, including `forge-customer` members who use ArchitectIQ. PACE is a shared compliance workspace: the policy list, framework list, evaluation list, status, results and statistics are visible to every signed-in user, and the list is not filtered by who started an evaluation. This is a design decision for a single-tenant deployment, not an oversight. If your customers should not see PACE assessments, do not put them in the same user pool, or add a group check to these handlers.

The routes that check only for a valid token are:

- `GET /api/pace/policies`
- `GET /api/pace/frameworks`
- `GET /api/pace/evaluations`
- `GET /api/pace/evaluations/stats`
- `GET /api/pace/evaluations/{evaluationId}/status`
- `GET /api/pace/evaluations/{evaluationId}/results`

`DELETE /api/pace/evaluations/{evaluationId}` requires only a token but is limited to the user who started the evaluation. Two routes need no token: `GET /api/pace/health` and `GET /api/pace/config`.

Routes with a group requirement:

| Route | Required group |
|---|---|
| `POST /api/pace/policies`, `POST /api/pace/presigned-url`, `POST /api/pace/evaluations` | `forge-pace-admin` |
| `GET /api/pace/evaluations/{evaluationId}/review`, `GET .../audit-trail`, `PATCH .../findings/{findingId}`, `POST .../approve`, `POST .../send-back`, `POST .../override`, `POST .../note` | `forge-pace-reviewer` |
| `GET /api/pace/audit` | `forge-pace-admin` or `forge-pace-reviewer` |

## ArchitectIQ request visibility

ArchitectIQ requests are private to their owner, with one exception. `GET /api/architect/architecture/{requestId}` and `GET /api/architect/admin/requests` return another user's request only to members of `forge-internal`. `forge-pace-admin` is not in the ArchitectIQ admin group set, so PACE runners cannot read customer ArchitectIQ requests. An owner who is not a member of `forge-internal` receives `404` for a request that is not theirs, which does not confirm that the request exists. A user who needs both products must be assigned each group deliberately.

ArchitectIQ stores the caller's `cognito:username` as the owner of a request. Treat the pool as one trust domain: the shared PACE workspace above applies to every user in it.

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
| Enter PACE and read evaluation results | Yes | Yes | No |
| Create or upload a policy | Yes | No | No |
| Run an evaluation | Yes | No | No |
| Read the audit list | Yes | Yes | No |
| Read an evaluation review | No | Yes | No |
| Change a finding disposition | No | Yes | No |
| Approve and publish | No | Yes, except their own evaluation | No |
| Export the adjudication audit trail | No | Yes | No |

Protected API routes return `401` without a valid JWT. The exceptions are the health, configuration and `/auth/login` routes, which need no token. An authenticated caller with the wrong role receives `403`.

## First evaluation

Register the included fictional policy fixtures:

```bash
scripts/seed-pace-policies.sh
```

Then:

1. Sign in as `forge-runner` and start an evaluation.
2. Confirm the runner cannot open or mutate the review surface.
3. Sign in separately as `forge-reviewer`.
4. Review every finding and resolve all follow-up flags. **Confirm** keeps a valid finding open, and after approval PACE requests generated remediation for it. **Accept Risk** requires a justification, authority reference, and future expiry. It records tolerated risk but leaves the unmet requirement in the compliance verdict and receives no generated remediation.
5. Confirm the reviewer cannot start a new evaluation.
6. Approve the runner's evaluation.
7. Download the audit trail and verify the runner identity and assessment lifecycle, reviewer and approver identities, timestamps, raw verdict, adjusted verdict, and final review status.
