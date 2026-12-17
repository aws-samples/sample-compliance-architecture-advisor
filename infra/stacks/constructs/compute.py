from aws_cdk import (
    aws_lambda as _lambda,
    aws_iam as iam,
    Duration,
)
from constructs import Construct

from .key_grants import (
    grant_data_key_decrypt,
    grant_data_key_encrypt_decrypt,
)

# Pinned physical Lambda names (#105). Only the two functions that are the
# target of a lambda:InvokeFunction call need them, so their ARNs can be
# built as strings inside lambda_role's policy without creating a
# CloudFormation dependency cycle. Mirrors Forge-Pace-* (pace_compute.py).
PROCESS_FN_NAME = "Forge-Architect-ProcessWorkload"
CFN_FN_NAME = "Forge-Architect-GenerateCfn"


class ComputeConstruct(Construct):
    """ArchitectIQ Lambda functions + execution roles.

    The DynamoDB table and both S3 buckets are owned by SharedStack and
    read directly off it — `requests_table` (the shared single-table) plus
    `shared_stack.policy_bucket` / `shared_stack.cfn_bucket` (#95).
    `kb_stack` is still needed, but only for the Bedrock agent identifiers
    (`agent_id` / `agent_alias_id`) that the KB stack publishes.
    """

    def __init__(
        self,
        scope: Construct,
        id: str,
        config: dict,
        kb_stack,
        requests_table,
        lambda_vpc_config: dict,
        shared_stack=None,
    ):
        super().__init__(scope, id)

        partition = config["partition"]
        bedrock_cfg = config["bedrock"]
        # features.bedrock gates every Bedrock IAM grant in this construct
        # (#94). iso sets it false — Bedrock has no endpoint in ISO regions
        # and the deployment is expected to call a self-hosted inference
        # endpoint instead — so attaching bedrock:* there granted access to
        # a service the partition cannot reach and must not be entitled to.
        bedrock_enabled = config["features"].get("bedrock", False)
        guardrails_enabled = (
            bedrock_enabled
            and config["features"].get("bedrock_guardrails", False)
        )
        # Agent IDs come from the KB stack once it provisions the Bedrock
        # Agent. They stay "PLACEHOLDER" when the KB is not deployed. In that
        # case process_workload uses Converse with MODEL_ID instead of calling
        # InvokeAgent. A context override still wins when a Lambda-only
        # redeploy points at a pre-existing agent.
        agent_id = (
            scope.node.try_get_context("agent_id")
            or getattr(kb_stack, "agent_id", None)
            or "PLACEHOLDER"
        )
        agent_alias_id = (
            scope.node.try_get_context("agent_alias_id")
            or getattr(kb_stack, "agent_alias_id", None)
            or "PLACEHOLDER"
        )

        self.requests_table = requests_table

        # Writer role used by submit_workload and generate_cfn. It can write
        # the request table and generated-template bucket. Read-only request
        # handlers get a separate role below.
        app_access_statements = [
            iam.PolicyStatement(
                actions=[
                    "dynamodb:PutItem",
                    "dynamodb:GetItem",
                    "dynamodb:UpdateItem",
                    "dynamodb:Query",
                ],
                resources=[
                    self.requests_table.table_arn,
                    f"{self.requests_table.table_arn}/index/*",
                ],
            ),
            iam.PolicyStatement(
                actions=["s3:PutObject", "s3:GetObject"],
                resources=[f"{shared_stack.cfn_bucket.bucket_arn}/*"],
            ),
        ]

        # bedrock:InvokeAgent is deliberately NOT granted here (#105).
        # process_workload is the only handler that calls invoke_agent,
        # and it runs under process_role below, which grants it.
        #
        # bedrock:InvokeModel is gated on features.bedrock (#94) — a
        # partition without Bedrock (iso) must not carry the grant at all.
        if bedrock_enabled:
            app_access_statements.append(
                iam.PolicyStatement(
                    actions=["bedrock:InvokeModel"],
                    resources=[
                        # Cross-region inference profiles route
                        # to any us-* region; foundation-model
                        # ARN must match all regions.
                        f"arn:{partition}:bedrock:*::"
                        f"foundation-model/*",
                        f"arn:{partition}:bedrock:"
                        f"{scope.region}:{scope.account}"
                        ":inference-profile/*",
                    ],
                )
            )

        lambda_role = iam.Role(
            self, "LambdaRole",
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
                "AppAccess": iam.PolicyDocument(
                    statements=app_access_statements,
                ),
            },
        )

        read_role = iam.Role(
            self, "ReadLambdaRole",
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
                "ReadAccess": iam.PolicyDocument(statements=[
                    iam.PolicyStatement(
                        actions=["dynamodb:GetItem", "dynamodb:Query"],
                        resources=[
                            self.requests_table.table_arn,
                            f"{self.requests_table.table_arn}/index/*",
                        ],
                    ),
                ]),
            },
        )

        # Add guardrail permissions if enabled
        if guardrails_enabled:
            lambda_role.add_to_policy(iam.PolicyStatement(
                actions=["bedrock:ApplyGuardrail"],
                resources=[
                    f"arn:{partition}:bedrock:"
                    f"{scope.region}:{scope.account}:guardrail/*"
                ],
            ))

        allowed_origin = config.get("frontend", {}).get(
            "allowed_origin", ""
        )

        env_vars = {
            "REQUESTS_TABLE": self.requests_table.table_name,
            "AGENT_ID": agent_id,
            "AGENT_ALIAS_ID": agent_alias_id,
            # Both buckets are read straight off SharedStack, which owns
            # them (#95). Going through kb_stack's re-expose added a
            # cross-stack hop for no benefit.
            "CFN_BUCKET": shared_stack.cfn_bucket.bucket_name,
            "POLICY_BUCKET": shared_stack.policy_bucket.bucket_name,
            "APPROVED_SERVICES_KEY": "approved-services/approved-services.md",
            "MODEL_ID": bedrock_cfg["model_id"],
            "PARTITION": partition,
            "ALLOWED_ORIGIN": allowed_origin,
            "GUARDRAIL_ENABLED": str(guardrails_enabled).lower(),
            # Prefer the guardrail provisioned in SharedStack (#30); fall
            # back to a manually-set config id for BYO-guardrail cases.
            "GUARDRAIL_ID": (
                getattr(shared_stack, "guardrail_id", "")
                or bedrock_cfg.get("guardrail_id", "")
            ),
            "GUARDRAIL_VERSION": (
                getattr(shared_stack, "guardrail_version", "")
                or bedrock_cfg.get("guardrail_version", "DRAFT")
            ),
            "PRICING_SOURCE": config.get(
                "pricing", {}
            ).get("source", "static"),
            "PAYER_ROLE_ARN": config.get(
                "pricing", {}
            ).get("payer_role_arn", ""),
        }

        # Submit Lambda
        self.submit_fn = _lambda.Function(
            self, "SubmitWorkloadFn",
            runtime=_lambda.Runtime.PYTHON_3_12,
            handler="index.handler",
            code=_lambda.Code.from_asset("../backend/architect/submit_workload"),
            role=lambda_role,
            environment=env_vars,
            timeout=Duration.seconds(30),
            memory_size=256,
            **lambda_vpc_config,
        )

        # Process Lambda with separate role
        process_access_statements = [
            iam.PolicyStatement(
                actions=[
                    "dynamodb:UpdateItem",
                    "dynamodb:GetItem",
                ],
                resources=[self.requests_table.table_arn],
            ),
            # process_workload loads the approved-services fixture for its
            # programmatic service check. This grant was previously attached
            # to the shared writer role, which process_workload does not use.
            iam.PolicyStatement(
                actions=["s3:GetObject"],
                resources=[f"{shared_stack.policy_bucket.bucket_arn}/*"],
            ),
        ]

        # Bedrock grants are gated on features.bedrock (#94). With a
        # Knowledge Base, process_workload invokes the one Agent alias. The
        # shipped sandbox leaves the KB off, so process_workload falls back to
        # Converse on MODEL_ID and needs InvokeModel as well.
        if bedrock_enabled:
            process_access_statements.append(
                iam.PolicyStatement(
                    actions=["bedrock:InvokeModel"],
                    resources=[
                        f"arn:{partition}:bedrock:*::foundation-model/*",
                        f"arn:{partition}:bedrock:{scope.region}:"
                        f"{scope.account}:inference-profile/*",
                    ],
                )
            )
            # Scoped to the ONE alias this role invokes, not agent-alias/*
            # (#105 names this wildcard explicitly). The alias ARN shape is
            # agent-alias/{agentId}/{aliasId}; both ids are already in scope
            # above and are already consumed as AGENT_ID / AGENT_ALIAS_ID
            # env vars on these functions, so referencing them here adds no
            # cross-stack coupling that isn't there already.
            #
            # When the KB stack is not provisioned both resolve to
            # "PLACEHOLDER", producing an ARN that matches no real alias —
            # i.e. the grant is inert rather than account-wide, which is the
            # correct outcome for a partition with no agent to call.
            process_access_statements.append(
                iam.PolicyStatement(
                    actions=["bedrock:InvokeAgent"],
                    resources=[
                        f"arn:{partition}:bedrock:"
                        f"{scope.region}:{scope.account}"
                        f":agent-alias/{agent_id}/{agent_alias_id}"
                    ],
                )
            )
        if guardrails_enabled:
            process_access_statements.append(
                iam.PolicyStatement(
                    actions=["bedrock:ApplyGuardrail"],
                    resources=[
                        f"arn:{partition}:bedrock:"
                        f"{scope.region}:{scope.account}"
                        ":guardrail/*"
                    ],
                )
            )

        process_role = iam.Role(
            self, "ProcessLambdaRole",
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
                "ProcessAccess": iam.PolicyDocument(
                    statements=process_access_statements,
                ),
            },
        )

        # Data CMK (data_protection.cmk), sized to each role's data access
        # (see key_grants.py). GetArchitecture/ListRequests only read the
        # request table. The writer and process roles update the table or
        # write generated objects, so they need encrypt/decrypt.
        grant_data_key_decrypt(shared_stack, read_role)
        grant_data_key_encrypt_decrypt(
            shared_stack, lambda_role, process_role,
        )

        self.process_fn = _lambda.Function(
            self, "ProcessWorkloadFn",
            # Explicit physical name (#105). submit_workload's invoke
            # permission is scoped to this exact ARN, and the ARN has to be
            # string-built rather than read off the function, because
            # referencing process_fn/cfn_fn attributes from lambda_role's
            # policy creates a CloudFormation dependency cycle (cfn_fn
            # *uses* lambda_role). Same pattern as Forge-Pace-* in
            # pace_compute.py.
            function_name=PROCESS_FN_NAME,
            runtime=_lambda.Runtime.PYTHON_3_12,
            handler="index.handler",
            code=_lambda.Code.from_asset(
                "../backend/architect/process_workload"
            ),
            role=process_role,
            environment=env_vars,
            timeout=Duration.minutes(10),
            memory_size=512,
            **lambda_vpc_config,
        )

        # Allow assuming payer role for live pricing queries
        payer_role_arn = config.get("pricing", {}).get(
            "payer_role_arn", ""
        )
        if payer_role_arn:
            process_role.add_to_policy(iam.PolicyStatement(
                actions=["sts:AssumeRole"],
                resources=[payer_role_arn],
            ))

        self.submit_fn.add_environment(
            "PROCESS_FN_NAME", self.process_fn.function_name,
        )

        # Get Lambda
        self.get_fn = _lambda.Function(
            self, "GetArchitectureFn",
            runtime=_lambda.Runtime.PYTHON_3_12,
            handler="index.handler",
            code=_lambda.Code.from_asset(
                "../backend/architect/get_architecture"
            ),
            role=read_role,
            environment=env_vars,
            timeout=Duration.seconds(30),
            memory_size=256,
            **lambda_vpc_config,
        )

        # List Lambda
        self.list_fn = _lambda.Function(
            self, "ListRequestsFn",
            runtime=_lambda.Runtime.PYTHON_3_12,
            handler="index.handler",
            code=_lambda.Code.from_asset("../backend/architect/list_requests"),
            role=read_role,
            environment=env_vars,
            timeout=Duration.seconds(30),
            memory_size=256,
            **lambda_vpc_config,
        )

        # CloudFormation generation Lambda
        self.cfn_fn = _lambda.Function(
            self, "GenerateCfnFn",
            # Explicit physical name (#105) — generate_cfn re-invokes
            # itself via context.function_name, and lambda_role's invoke
            # permission is scoped to this exact ARN.
            function_name=CFN_FN_NAME,
            runtime=_lambda.Runtime.PYTHON_3_12,
            handler="index.handler",
            code=_lambda.Code.from_asset("../backend/architect/generate_cfn"),
            role=lambda_role,
            environment=env_vars,
            timeout=Duration.minutes(10),
            memory_size=512,
            **lambda_vpc_config,
        )

        # Allow the shared Lambda role to invoke exactly the two functions
        # that are real invoke targets (#105). Previously this was a
        # wildcard over function:ForgeArchitectAPI-*, which let any handler
        # on this role invoke every other Lambda in the stack. Traced call
        # sites are:
        #   submit_workload -> process_fn (async fan-out, PROCESS_FN_NAME)
        #   generate_cfn    -> itself (context.function_name self-invoke)
        # The ARNs are string-built on purpose: referencing
        # cfn_fn.function_arn here would create a CloudFormation cycle,
        # because cfn_fn's role IS lambda_role.
        lambda_fn_prefix = (
            f"arn:{partition}:lambda:{scope.region}"
            f":{scope.account}:function:"
        )
        lambda_role.add_to_policy(iam.PolicyStatement(
            actions=["lambda:InvokeFunction"],
            resources=[
                f"{lambda_fn_prefix}{PROCESS_FN_NAME}",
                f"{lambda_fn_prefix}{CFN_FN_NAME}",
            ],
        ))
