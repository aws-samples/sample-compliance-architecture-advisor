from aws_cdk import (
    aws_lambda as _lambda,
    aws_iam as iam,
    Duration,
)
from constructs import Construct

from .key_grants import grant_data_key_decrypt, grant_data_key_encrypt_decrypt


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
    # API handlers. It runs on the shared read-only role (DynamoDB Get/Query).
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
    # so it takes the long 15-min/1024MB preset like ProcessEval. It has its
    # own role with bedrock:InvokeModel, s3:PutObject on the validated prefix,
    # and StartIngestionJob (when kb_enabled).
    ("ProcessApprovalFn", "ProcessApproval", "process-approval",
        15 * 60, 1024, False),
    # Evaluation-level review actions (pace-review-and-adjudication tasks
    # 7.2 / 7.3 / 7.4) — Send Back / Override verdict / Add review note.
    # DynamoDB-only (NO Bedrock, NO publish — none of these three publish), so
    # the fast 10s/256MB preset like the other API handlers, NOT the long
    # ProcessEval/ApproveEval preset. They run on the shared write role (no
    # DeleteItem).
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

        # Per-function execution roles (least privilege). Each role carries
        # exactly the DynamoDB, S3, Bedrock and Lambda actions its handler
        # (and the lib code it imports) calls. Derived from
        # backend/pace/src: dynamo-client.ts, idempotency.ts, s3-presigner.ts,
        # validated-service-publisher.ts, bedrock-client.ts and the handlers.
        # Nothing in backend/pace calls dynamodb:Scan, s3:DeleteObject or
        # s3:ListBucket, so none of those are granted. dynamodb:DeleteItem is
        # granted only to DeleteEvalFn.
        table_arns = [table.table_arn, f"{table.table_arn}/index/*"]
        bucket_arn = policy_bucket.bucket_arn
        # Keep in step with the VALIDATED_PREFIX env var below.
        validated_prefix = "validated-services/"
        # Keep in step with generatePresignedUploadUrl in s3-presigner.ts.
        upload_prefix = "policies/user-uploaded/"

        def ddb(actions):
            return iam.PolicyStatement(actions=actions, resources=table_arns)

        # Read: GetCommand and QueryCommand only.
        ddb_read = ["dynamodb:GetItem", "dynamodb:Query"]
        # Write: adds Put, Update and ConditionCheck (used inside
        # TransactWriteItems). No DeleteItem.
        ddb_write = ddb_read + [
            "dynamodb:PutItem",
            "dynamodb:UpdateItem",
            "dynamodb:ConditionCheckItem",
        ]

        bedrock_statements = []
        if bedrock_enabled:
            bedrock_statements.append(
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
        if guardrails_enabled:
            bedrock_statements.append(iam.PolicyStatement(
                actions=["bedrock:ApplyGuardrail"],
                resources=[
                    f"arn:{partition}:bedrock:"
                    f"{scope.region}:{scope.account}:guardrail/*"
                ],
            ))

        # KB id / data-source id reach PACE only via `--context` today, so
        # by default KB_ID is "" and PACE's post-write ingestion trigger has
        # no target. That gap is tracked as its own issue (#60, with the
        # `knowledge-base/*` scoping in #61) and is NOT fixed here. Do not
        # read the presence of these env vars as "ingestion is wired".
        kb_id = scope.node.try_get_context("kb_id") or ""
        validated_data_source_id = (
            scope.node.try_get_context("validated_data_source_id") or ""
        )
        # StartIngestionJob is a Bedrock *Knowledge Base* API, so it is
        # gated on BOTH features.bedrock and features.knowledge_base (#94).
        # Mirrors the `kb_enabled` condition in knowledge_base.py; keep the
        # two in step.
        kb_enabled = (
            bedrock_enabled
            and config["features"].get("knowledge_base", False)
        )
        ingestion_statements = []
        if kb_enabled:
            ingestion_statements.append(iam.PolicyStatement(
                actions=["bedrock:StartIngestionJob"],
                resources=[
                    f"arn:{partition}:bedrock:"
                    f"{scope.region}:{scope.account}:knowledge-base/*"
                ],
            ))

        # Cross-Lambda async invokes. `fn.grant_invoke(caller)` would put a
        # Fn::GetAtt of the target into the caller role's policy and create a
        # CloudFormation cycle (CLAUDE.md gotcha #6), so each ARN is built
        # from the pinned physical name instead. Exact targets only:
        #   - StartEvalFn -> ProcessEvaluation (#95)
        #   - ApproveEvalFn -> ProcessApproval (async-split #SPLIT), on its
        #     own role below.
        invoke_process_eval = iam.PolicyStatement(
            actions=["lambda:InvokeFunction"],
            resources=[
                f"arn:{partition}:lambda:"
                f"{scope.region}:{scope.account}"
                f":function:{PROCESS_EVAL_FN_NAME}",
            ],
        )

        basic_managed = [
            iam.ManagedPolicy.from_aws_managed_policy_name(
                "service-role/AWSLambdaBasicExecutionRole"
            ),
            iam.ManagedPolicy.from_aws_managed_policy_name(
                "service-role/AWSLambdaVPCAccessExecutionRole"
            ),
        ]

        def make_role(role_id, statements):
            return iam.Role(
                self, role_id,
                assumed_by=iam.ServicePrincipal("lambda.amazonaws.com"),
                managed_policies=list(basic_managed),
                inline_policies=(
                    {"Access": iam.PolicyDocument(statements=statements)}
                    if statements else None
                ),
            )

        # No data access at all: unauthenticated health and config routes.
        no_data_role = make_role("PaceNoDataRole", [])
        # Read-only authenticated functions.
        read_role = make_role("PaceReadRole", [ddb(ddb_read)])
        # Authenticated functions that write DynamoDB (no delete).
        write_role = make_role("PaceWriteRole", [ddb(ddb_write)])
        # StartEvalFn: DynamoDB writes plus the ProcessEvaluation invoke.
        start_eval_role = make_role(
            "PaceStartEvalRole", [ddb(ddb_write), invoke_process_eval],
        )
        # DeleteEvalFn: the only role with DeleteItem. It also reads the
        # evaluation status and writes the audit entry.
        delete_eval_role = make_role(
            "PaceDeleteEvalRole",
            [ddb(ddb_read + ["dynamodb:PutItem", "dynamodb:DeleteItem"])],
        )
        # PresignedUrlFn: signs a PUT, so the role needs PutObject on the
        # upload prefix only. No DynamoDB.
        presign_role = make_role("PacePresignRole", [
            iam.PolicyStatement(
                actions=["s3:PutObject"],
                resources=[f"{bucket_arn}/{upload_prefix}*"],
            ),
        ])
        # ProcessEvalFn: DynamoDB writes, S3 read of policy documents,
        # Bedrock.
        process_eval_role = make_role("PaceProcessEvalRole", [
            ddb(ddb_write),
            iam.PolicyStatement(
                actions=["s3:GetObject"],
                resources=[f"{bucket_arn}/*"],
            ),
        ] + bedrock_statements)
        # RemediateEvalFn: Bedrock only. The handler holds no DynamoDB or S3
        # client (the approval worker passes it the gaps).
        remediate_role = make_role("PaceRemediateRole", bedrock_statements)
        # ProcessApprovalFn: DynamoDB writes, S3 publish to the validated
        # prefix, Bedrock remediation, optional KB ingestion.
        process_approval_role = make_role("PaceProcessApprovalRole", [
            ddb(ddb_write),
            iam.PolicyStatement(
                actions=["s3:PutObject"],
                resources=[f"{bucket_arn}/{validated_prefix}*"],
            ),
        ] + bedrock_statements + ingestion_statements)

        function_roles = {
            "HealthFn": no_data_role,
            "ConfigFn": no_data_role,
            "ListPoliciesFn": read_role,
            "FrameworksFn": read_role,
            "GetEvalStatusFn": read_role,
            "GetEvalResultsFn": read_role,
            "GetEvalReviewFn": read_role,
            "GetAuditTrailFn": read_role,
            "ListEvalsFn": read_role,
            "ListAuditFn": read_role,
            "EvalStatsFn": read_role,
            "CreatePolicyFn": write_role,
            "PatchFindingFn": write_role,
            "SendBackEvalFn": write_role,
            "OverrideVerdictFn": write_role,
            "AddReviewNoteFn": write_role,
            "StartEvalFn": start_eval_role,
            "DeleteEvalFn": delete_eval_role,
            "PresignedUrlFn": presign_role,
            "ProcessEvalFn": process_eval_role,
            "RemediateEvalFn": remediate_role,
            "ProcessApprovalFn": process_approval_role,
        }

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

        # Data CMK (data_protection.cmk), sized to each role's data access
        # (see key_grants.py). no_data_role (health, config) and
        # remediate_role (Bedrock only) touch neither the table nor a bucket,
        # so they get no key grant.
        grant_data_key_decrypt(shared_stack, read_role)
        grant_data_key_encrypt_decrypt(
            shared_stack,
            write_role,
            start_eval_role,
            delete_eval_role,
            presign_role,
            process_eval_role,
            process_approval_role,
            approval_invoker_role,
        )

        auth_cfg = config.get("auth", {})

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
            "AUTH_PROVIDER": auth_cfg.get("provider", "cognito"),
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

        function_roles["ApproveEvalFn"] = approval_invoker_role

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
                role=function_roles[logical],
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
