from aws_cdk import (
    aws_lambda as _lambda,
    aws_iam as iam,
    Duration,
)
from constructs import Construct


PACE_FN_PREFIX = "Forge-Pace-"

PACE_FUNCTIONS = [
    # (logical_id, function_name suffix, dist_dir, timeout, memory, async_invoke_target)
    ("HealthFn", "Health", "health", 5, 128, False),
    ("ListPoliciesFn", "ListPolicies", "list-policies", 30, 256, False),
    ("CreatePolicyFn", "CreatePolicy", "create-policy", 30, 256, False),
    ("PresignedUrlFn", "PresignedUrl", "generate-presigned-url", 10, 128, False),
    ("FrameworksFn", "Frameworks", "frameworks", 10, 256, False),
    ("StartEvalFn", "StartEvaluation", "start-evaluation", 30, 256, False),
    ("ProcessEvalFn", "ProcessEvaluation", "process-evaluation",
        15 * 60, 1024, False),
    # Remediation phase (phase 2) — a second Bedrock call, so it takes the
    # same 15-min budget as ProcessEval (worst-case 3× re-prompts over the
    # 240s BEDROCK_CLIENT_CONFIG socket timeout = 720s < 900s). Not yet an
    # async-invoke target: the approval-path wiring is a later task in the
    # pace-review-and-adjudication spec (1.3 / 7.1).
    ("RemediateEvalFn", "RemediateEvaluation", "remediate-evaluation",
        15 * 60, 1024, False),
    ("GetEvalStatusFn", "GetEvalStatus", "get-evaluation-status", 10, 256, False),
    ("GetEvalResultsFn", "GetEvalResults", "get-evaluation-results", 10, 256, False),
    # Per-finding adjudication (pace-review-and-adjudication task 5.2):
    # PATCH .../findings/{findingId} — accept/edit/dismiss. DynamoDB-only
    # (no Bedrock), so the fast 10s/256MB preset like the other API handlers.
    ("PatchFindingFn", "PatchFinding", "patch-finding", 10, 256, False),
    # Review read path (pace-review-and-adjudication task 6):
    # GET .../review — returns the raw + adjusted per-framework verdict
    # matrices and the working findings with their dispositions. DynamoDB-only
    # (no Bedrock), so the fast 10s/256MB preset like the other API handlers.
    ("GetEvalReviewFn", "GetEvalReview", "get-evaluation-review", 10, 256, False),
    # Audit-trail export (pace-review-and-adjudication task 8.5):
    # GET .../audit-trail — assembles the single portable "assessment package"
    # artifact (original snapshot + every audit event + final dispositions with
    # justifications/authorities + raw and adjusted verdicts). Read-only,
    # DynamoDB-only (no Bedrock), so the fast 10s/256MB preset like the other
    # API handlers. The shared pace_role's DynamoDB grant covers the reads; no
    # new IAM grant is needed.
    ("GetAuditTrailFn", "GetAuditTrail", "get-audit-trail", 10, 256, False),
    # Approval gate (pace-review-and-adjudication task 7.1; async-split #SPLIT):
    # POST .../approve — the ONLY path to publication. It now ONLY runs the
    # synchronous gate (all-dispositioned + no-open-flags + separation-of-duties
    # + record approver + audit + reviewStatus->in_review), then async-invokes
    # the ProcessApproval worker (InvocationType 'Event') and returns 202. The
    # minutes-long remediation Bedrock call + publish moved to ProcessApproval,
    # because the HTTP API caps a request at 29s and the old synchronous path
    # always 503'd the client. It also async-invokes another Lambda, so it needs
    # the narrowed lambda:InvokeFunction grant (extended below).
    #
    # PRESET DECISION: kept at the long 15-min/1024MB preset (NOT dropped to the
    # fast API preset). Although the gate itself is DynamoDB-only and sub-second,
    # the handler still STATICALLY imports approval.ts, whose module graph
    # reaches the Bedrock/S3/long transport clients (shared gate + typed errors +
    # the processApproval/publish code live in the same module). The #96
    # transport-budget invariant (aws-client-config.test.ts) is import-graph
    # based: a reachable preset's worst case must fit the Lambda timeout. Those
    # budgets (e.g. BEDROCK worst case) do not fit a 10s timeout, so lowering it
    # would (correctly) fail that guard. Keeping the long preset is the lower-
    # risk, invariant-respecting choice; a future split of approval.ts into a
    # gate-only module with no heavy imports could justify the fast preset.
    ("ApproveEvalFn", "ApproveEvaluation", "approve-evaluation",
        15 * 60, 1024, False),
    # Approval worker (async-split #SPLIT): the slow remediate+publish tail of
    # the approve path, invoked asynchronously by ApproveEvalFn. It makes the
    # remediation Bedrock InvokeModel call (worst-case 3x re-prompts over the
    # 240s socket timeout) and publishes to S3 (+ KB ingestion when kb_enabled),
    # so it takes the long 15-min/1024MB preset like ProcessEval. The shared
    # pace_role already grants bedrock:InvokeModel, S3, and StartIngestionJob
    # (when kb_enabled) — no NEW grant is needed for publication itself.
    ("ProcessApprovalFn", "ProcessApproval", "process-approval",
        15 * 60, 1024, False),
    # Evaluation-level review actions (pace-review-and-adjudication tasks
    # 7.2 / 7.3 / 7.4) — Send Back / Override verdict / Add review note.
    # DynamoDB-only (NO Bedrock, NO publish — none of these three publish), so
    # the fast 10s/256MB preset like the other API handlers, NOT the long
    # ProcessEval/ApproveEval preset. The shared pace_role's DynamoDB grant
    # covers them; no new IAM grant is needed.
    ("SendBackEvalFn", "SendBackEvaluation", "send-back-evaluation",
        10, 256, False),
    ("OverrideVerdictFn", "OverrideVerdict", "override-verdict", 10, 256, False),
    ("AddReviewNoteFn", "AddReviewNote", "add-review-note", 10, 256, False),
    ("DeleteEvalFn", "DeleteEvaluation", "delete-evaluation", 10, 256, False),
    ("ListEvalsFn", "ListEvaluations", "list-evaluations", 10, 256, False),
    ("ListAuditFn", "ListAudit", "list-audit", 10, 256, False),
    ("EvalStatsFn", "EvalStats", "evaluation-stats", 10, 256, False),
    ("ConfigFn", "Config", "config", 5, 128, False),
]

# The single cross-Lambda invoke target in PACE: start-evaluation calls
# process-evaluation asynchronously (#95). Derived from the same suffix
# the Function below is named with, so the IAM ARN and the physical name
# cannot drift apart.
PROCESS_EVAL_FN_NAME = f"{PACE_FN_PREFIX}ProcessEvaluation"

# The second cross-Lambda invoke target in PACE (async-split #SPLIT):
# approve-evaluation calls process-approval asynchronously. Same pinned-
# physical-name convention as PROCESS_EVAL_FN_NAME so the IAM ARN and the
# physical name cannot drift apart.
PROCESS_APPROVAL_FN_NAME = f"{PACE_FN_PREFIX}ProcessApproval"


class PaceComputeConstruct(Construct):
    """PACE TypeScript Lambda functions (Node 20).

    Bundles in `backend/pace/dist/{name}/handler.js` are produced by
    `cd backend/pace && npm run build` (esbuild). The CDK references
    these directories as Lambda assets — `cdk synth` succeeds against
    placeholder bundles when the real build hasn't run yet.
    """

    def __init__(
        self,
        scope: Construct,
        id: str,
        config: dict,
        shared_stack,
        lambda_vpc_config: dict,
    ):
        super().__init__(scope, id)

        partition = config["partition"]
        bedrock_cfg = config["bedrock"]
        # features.bedrock gates every Bedrock IAM grant below (#94). iso
        # sets it false, so PACE must not carry bedrock:* there.
        bedrock_enabled = config["features"].get("bedrock", False)
        guardrails_enabled = (
            bedrock_enabled
            and config["features"].get("bedrock_guardrails", False)
        )
        allowed_origin = config.get("frontend", {}).get(
            "allowed_origin", "",
        )

        table = shared_stack.table
        policy_bucket = shared_stack.policy_bucket

        # Shared execution role — every PACE Lambda gets the same DDB
        # + S3 + Bedrock perms. Tightening per-function is Phase-3 work.
        pace_access_statements = [
            iam.PolicyStatement(
                actions=[
                    "dynamodb:PutItem",
                    "dynamodb:GetItem",
                    "dynamodb:UpdateItem",
                    "dynamodb:DeleteItem",
                    "dynamodb:ConditionCheckItem",
                    "dynamodb:Query",
                    "dynamodb:Scan",
                ],
                resources=[
                    table.table_arn,
                    f"{table.table_arn}/index/*",
                ],
            ),
            iam.PolicyStatement(
                actions=[
                    "s3:GetObject",
                    "s3:PutObject",
                    "s3:DeleteObject",
                    "s3:ListBucket",
                ],
                resources=[
                    policy_bucket.bucket_arn,
                    f"{policy_bucket.bucket_arn}/*",
                ],
            ),
        ]

        if bedrock_enabled:
            pace_access_statements.append(
                iam.PolicyStatement(
                    actions=["bedrock:InvokeModel"],
                    resources=[
                        # Cross-region inference profiles (e.g.
                        # `us.anthropic.claude-sonnet-4-6`) route
                        # invocations to any us-* region, so the
                        # foundation-model ARN must allow all
                        # regions. The inference-profile ARN
                        # itself stays pinned to this region/
                        # account because that's where the alias
                        # is registered.
                        f"arn:{partition}:bedrock:*::foundation-model/*",
                        f"arn:{partition}:bedrock:"
                        f"{scope.region}:{scope.account}"
                        ":inference-profile/*",
                    ],
                )
            )

        pace_role = iam.Role(
            self, "PaceLambdaRole",
            assumed_by=iam.ServicePrincipal("lambda.amazonaws.com"),
            managed_policies=[
                iam.ManagedPolicy.from_aws_managed_policy_name(
                    "service-role/AWSLambdaBasicExecutionRole"
                ),
                iam.ManagedPolicy.from_aws_managed_policy_name(
                    "service-role/AWSLambdaVPCAccessExecutionRole"
                ),
            ],
            inline_policies={
                "PaceAccess": iam.PolicyDocument(
                    statements=pace_access_statements,
                ),
            },
        )

        if guardrails_enabled:
            pace_role.add_to_policy(iam.PolicyStatement(
                actions=["bedrock:ApplyGuardrail"],
                resources=[
                    f"arn:{partition}:bedrock:"
                    f"{scope.region}:{scope.account}:guardrail/*"
                ],
            ))

        # KB id / data-source id reach PACE only via `--context` today, so
        # by default KB_ID is "" and PACE's post-write ingestion trigger has
        # no target. That gap is tracked as its own issue (#60, with the
        # `knowledge-base/*` scoping in #61) and is NOT fixed here — the fix
        # is a cross-stack wiring change (pass kb_stack.knowledge_base_id
        # into this construct), not a hardening tweak. Do not read the
        # presence of these env vars as "ingestion is wired".
        kb_id = scope.node.try_get_context("kb_id") or ""
        validated_data_source_id = (
            scope.node.try_get_context("validated_data_source_id") or ""
        )
        # StartIngestionJob is a Bedrock *Knowledge Base* API, so it is
        # gated on BOTH features.bedrock and features.knowledge_base (#94).
        # features.bedrock alone is not enough: example-own-account sets
        # bedrock: true with knowledge_base: false, and KnowledgeBaseStack
        # requires both to provision anything — so that config was carrying
        # StartIngestionJob on knowledge-base/* with no knowledge base in
        # the account to ingest into. Mirrors the `kb_enabled` condition in
        # knowledge_base.py; keep the two in step.
        kb_enabled = (
            bedrock_enabled
            and config["features"].get("knowledge_base", False)
        )
        if kb_enabled:
            pace_role.add_to_policy(iam.PolicyStatement(
                actions=["bedrock:StartIngestionJob"],
                resources=[
                    f"arn:{partition}:bedrock:"
                    f"{scope.region}:{scope.account}:knowledge-base/*"
                ],
            ))

        # Two cross-Lambda async invokes in PACE:
        #   - start-evaluation → process-evaluation (#95)
        #   - approve-evaluation → process-approval (async-split #SPLIT)
        # We can't use `fn.grant_invoke(caller)` because all PACE Lambdas share
        # `pace_role`. Verified mechanism (synth probe, not folklore): a grant
        # puts `Fn::GetAtt[<target>, Arn]` into the role's DefaultPolicy, and
        # CDK's Function emits `DependsOn: [<Role>DefaultPolicy, <Role>]` on
        # every function using that role — so DefaultPolicy → <target> →
        # DefaultPolicy, a genuine CloudFormation circular dependency.
        # CLAUDE.md gotcha #6. Each ARN is therefore string-built from the
        # pinned physical name; because `function_name` is a literal
        # (PACE_FN_PREFIX + suffix) the ARN is a plain string with no token, so
        # nothing points back at the function resource and there is no cycle.
        #
        # Narrowed to the EXACT two invoke targets (not `function:Forge-Pace-*`):
        # these are the only cross-Lambda calls in backend/pace (grep:
        # InvokeCommand appears solely in functions/start-evaluation/handler.ts
        # → PROCESS_EVALUATION_FUNCTION and functions/approve-evaluation/
        # handler.ts → PROCESS_APPROVAL_FUNCTION). A wildcard would let all PACE
        # Lambdas invoke each other — the same over-broad-IAM class as #105.
        # Only the start-evaluation worker target is shared. The higher-risk
        # process-approval target is granted solely to ApproveEvalFn below.
        pace_role.add_to_policy(iam.PolicyStatement(
            actions=["lambda:InvokeFunction"],
            resources=[
                f"arn:{partition}:lambda:"
                f"{scope.region}:{scope.account}"
                f":function:{PROCESS_EVAL_FN_NAME}",
            ],
        ))

        approval_invoker_role = iam.Role(
            self, "ApprovalInvokerRole",
            assumed_by=iam.ServicePrincipal("lambda.amazonaws.com"),
            managed_policies=[
                iam.ManagedPolicy.from_aws_managed_policy_name(
                    "service-role/AWSLambdaBasicExecutionRole"
                ),
                iam.ManagedPolicy.from_aws_managed_policy_name(
                    "service-role/AWSLambdaVPCAccessExecutionRole"
                ),
            ],
            inline_policies={
                "ApprovalAccess": iam.PolicyDocument(statements=[
                    iam.PolicyStatement(
                        actions=[
                            "dynamodb:GetItem",
                            "dynamodb:PutItem",
                            "dynamodb:UpdateItem",
                            "dynamodb:Query",
                        ],
                        resources=[
                            table.table_arn,
                            f"{table.table_arn}/index/*",
                        ],
                    ),
                    iam.PolicyStatement(
                        actions=["lambda:InvokeFunction"],
                        resources=[
                            f"arn:{partition}:lambda:"
                            f"{scope.region}:{scope.account}"
                            f":function:{PROCESS_APPROVAL_FN_NAME}",
                        ],
                    ),
                ]),
            },
        )

        auth_cfg = config.get("auth", {})
        hosted_ui_url = ""
        if shared_stack.user_pool_domain is not None:
            hosted_ui_url = shared_stack.user_pool_domain.base_url()

        env_vars = {
            "TABLE_NAME": table.table_name,
            "DOCUMENTS_BUCKET": policy_bucket.bucket_name,
            "VALIDATED_PREFIX": "validated-services/",
            "MODEL_ID": bedrock_cfg["model_id"],
            "PARTITION": partition,
            "ALLOWED_ORIGIN": allowed_origin,
            "FRONTEND_URL": allowed_origin,
            "KB_ID": kb_id,
            "VALIDATED_DATA_SOURCE_ID": validated_data_source_id,
            # Prefer the guardrail provisioned in SharedStack (#30); fall
            # back to a manually-set config id for BYO-guardrail cases.
            "GUARDRAIL_ID": (
                shared_stack.guardrail_id
                or bedrock_cfg.get("guardrail_id", "")
            ),
            "GUARDRAIL_VERSION": (
                shared_stack.guardrail_version
                or bedrock_cfg.get("guardrail_version", "DRAFT")
            ),
            "USER_POOL_ID": shared_stack.user_pool.user_pool_id,
            "USER_POOL_CLIENT_ID": shared_stack.app_client.user_pool_client_id,
            "AUTH_PROVIDER": auth_cfg.get("provider", "ldap"),
            "HOSTED_UI_URL": hosted_ui_url,
        }

        # Fail synth if guardrails are advertised on but no ID resolved —
        # catches a regression where the SharedStack guardrail creation is
        # skipped/renamed while the flag stays true (#30). Better a loud
        # synth error than silently running with the safety control dark.
        # Keyed off guardrails_enabled (#94), which folds in
        # features.bedrock: a partition with no Bedrock cannot have a
        # Bedrock guardrail, so demanding an ID there would be a false gate.
        if guardrails_enabled and not env_vars["GUARDRAIL_ID"]:
            raise ValueError(
                "features.bedrock_guardrails is true but no guardrail ID "
                "resolved. SharedStack should provision one, or set "
                "bedrock.guardrail_id for a bring-your-own guardrail."
            )

        self.functions = {}

        for (logical, suffix, dist_dir, timeout_s, memory_mb, _async) in (
            PACE_FUNCTIONS
        ):
            fn = _lambda.Function(
                self, logical,
                function_name=f"{PACE_FN_PREFIX}{suffix}",
                runtime=_lambda.Runtime.NODEJS_22_X,
                handler="handler.handler",
                code=_lambda.Code.from_asset(
                    f"../backend/pace/dist/{dist_dir}",
                ),
                role=(
                    approval_invoker_role
                    if logical == "ApproveEvalFn"
                    else pace_role
                ),
                environment=env_vars,
                timeout=Duration.seconds(timeout_s),
                memory_size=memory_mb,
                reserved_concurrent_executions=(
                    1 if logical == "ProcessApprovalFn" else None
                ),
                **lambda_vpc_config,
            )
            self.functions[logical] = fn

        # start-evaluation invokes process-evaluation asynchronously, and
        # approve-evaluation invokes process-approval asynchronously. IAM for
        # both targets is granted by the narrowed lambda:InvokeFunction
        # statement above; here we just plumb each worker's function name
        # through the caller's env var.
        process_fn = self.functions["ProcessEvalFn"]
        start_fn = self.functions["StartEvalFn"]
        start_fn.add_environment(
            "PROCESS_EVALUATION_FUNCTION", process_fn.function_name,
        )

        process_approval_fn = self.functions["ProcessApprovalFn"]
        approve_fn = self.functions["ApproveEvalFn"]
        approve_fn.add_environment(
            "PROCESS_APPROVAL_FUNCTION", process_approval_fn.function_name,
        )
