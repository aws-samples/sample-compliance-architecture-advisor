import aws_cdk as cdk
from aws_cdk import (
    aws_apigatewayv2 as apigw,
    aws_apigatewayv2_integrations as integrations,
    aws_apigatewayv2_authorizers as authorizers,
    aws_ec2 as ec2,
    CfnOutput,
)
from constructs import Construct
from .constructs.http_api_hardening import harden_http_api
from .constructs.key_grants import grant_data_key
from .constructs.pace_compute import PaceComputeConstruct


class PaceApiStack(cdk.Stack):
    """PACE TypeScript Lambdas + /api/pace HTTP API.

    Deliberately a separate HTTP API from the Architect stack for now —
    this keeps the two products independently deployable. CloudFront
    routes /api/pace/* and /api/architect/* to the right origin.

    Takes no `kb_stack`: PACE reads its bucket and table straight off
    SharedStack, and the KB id / data-source id it needs for ingestion
    come from CDK context, not from the KB stack object (#95).
    """

    def __init__(
        self, scope: Construct, id: str,
        shared_stack, config: dict, **kwargs,
    ):
        super().__init__(scope, id, **kwargs)

        is_private = config.get("features", {}).get("private_api", False)

        # Shared VPC config when private deployment is requested. PACE
        # itself doesn't need VPC unless the customer chooses private.
        lambda_vpc_config = {}
        if is_private:
            network_cfg = config.get("network", {})
            vpc_id = network_cfg.get("vpc_id")
            if vpc_id:
                vpc = ec2.Vpc.from_lookup(self, "Vpc", vpc_id=vpc_id)
            else:
                vpc = ec2.Vpc(
                    self, "Vpc",
                    ip_addresses=ec2.IpAddresses.cidr(
                        network_cfg.get("vpc_cidr", "10.1.0.0/16"),
                    ),
                    max_azs=2,
                    nat_gateways=0,
                    subnet_configuration=[
                        ec2.SubnetConfiguration(
                            name="Private",
                            subnet_type=ec2.SubnetType.PRIVATE_ISOLATED,
                            cidr_mask=24,
                        ),
                    ],
                )
            lambda_vpc_config = {
                "vpc": vpc,
                "vpc_subnets": ec2.SubnetSelection(
                    subnet_type=ec2.SubnetType.PRIVATE_ISOLATED,
                ),
            }

        compute = PaceComputeConstruct(
            self, "PaceCompute",
            config=config,
            shared_stack=shared_stack,
            lambda_vpc_config=lambda_vpc_config,
        )
        self.functions = compute.functions
        grant_data_key(self, shared_stack)

        allowed_origin = config.get("frontend", {}).get(
            "allowed_origin", "",
        )
        api_kwargs = {"api_name": "forge-pace-api"}
        # Same behavior as ArchitectApiStack: the public candidate uses
        # same-origin CloudFront routing, so no CORS policy is emitted when no
        # origin is configured (never a wildcard). With an origin configured,
        # CORS is pinned to that single origin.
        if allowed_origin:
            api_kwargs["cors_preflight"] = apigw.CorsPreflightOptions(
                allow_origins=[allowed_origin],
                allow_methods=[
                    apigw.CorsHttpMethod.GET,
                    apigw.CorsHttpMethod.POST,
                    apigw.CorsHttpMethod.PATCH,
                    apigw.CorsHttpMethod.DELETE,
                    apigw.CorsHttpMethod.OPTIONS,
                ],
                allow_headers=["Content-Type", "Authorization"],
            )
        api = apigw.HttpApi(self, "PaceApi", **api_kwargs)

        # F12: the execute-api endpoint is reachable directly and bypasses the
        # CloudFront WAF (an HTTP API cannot take a regional WAF). Stage
        # throttling is the compensating control; access logs cover the stage.
        harden_http_api(self, api, config)

        user_pool = shared_stack.user_pool
        app_client = shared_stack.app_client
        issuer_url = (
            f"https://cognito-idp.{self.region}.amazonaws.com"
            f"/{user_pool.user_pool_id}"
        )
        jwt_authorizer = authorizers.HttpJwtAuthorizer(
            "PaceCognitoAuthorizer",
            jwt_issuer=issuer_url,
            jwt_audience=[app_client.user_pool_client_id],
        )

        def integ(label, fn):
            return integrations.HttpLambdaIntegration(label, fn)

        # All routes prefixed with /api/pace per CLAUDE.md routing plan.
        # `health` is intentionally unauthed for liveness checks.
        api.add_routes(
            path="/api/pace/health",
            methods=[apigw.HttpMethod.GET],
            integration=integ(
                "PaceHealthInteg", self.functions["HealthFn"],
            ),
        )

        # Public /api/pace/config — returns non-secret deployment config so
        # the SPA can fetch pool IDs at runtime instead of baking them at
        # build. Lives under /api/pace/* so the existing CloudFront
        # behavior routes it without a new distribution behavior.
        api.add_routes(
            path="/api/pace/config",
            methods=[apigw.HttpMethod.GET],
            integration=integ("ConfigInteg", self.functions["ConfigFn"]),
        )

        authed = [
            ("/api/pace/policies", apigw.HttpMethod.GET,
                "ListPoliciesInteg", "ListPoliciesFn"),
            ("/api/pace/policies", apigw.HttpMethod.POST,
                "CreatePolicyInteg", "CreatePolicyFn"),
            ("/api/pace/presigned-url", apigw.HttpMethod.POST,
                "PresignedUrlInteg", "PresignedUrlFn"),
            ("/api/pace/frameworks", apigw.HttpMethod.GET,
                "FrameworksInteg", "FrameworksFn"),
            ("/api/pace/evaluations", apigw.HttpMethod.POST,
                "StartEvalInteg", "StartEvalFn"),
            ("/api/pace/evaluations", apigw.HttpMethod.GET,
                "ListEvalsInteg", "ListEvalsFn"),
            ("/api/pace/evaluations/{evaluationId}/status",
                apigw.HttpMethod.GET,
                "GetEvalStatusInteg", "GetEvalStatusFn"),
            ("/api/pace/evaluations/{evaluationId}/results",
                apigw.HttpMethod.GET,
                "GetEvalResultsInteg", "GetEvalResultsFn"),
            # Review read path (pace-review-and-adjudication task 6): returns
            # the raw + adjusted per-framework matrices and the findings with
            # their dispositions. Behind the JWT authorizer like every other
            # authed route; the dedicated reviewer/approver group + SoD is
            # task 11.
            ("/api/pace/evaluations/{evaluationId}/review",
                apigw.HttpMethod.GET,
                "GetEvalReviewInteg", "GetEvalReviewFn"),
            # Audit-trail export (pace-review-and-adjudication task 8.5):
            # returns the single portable assessment-package artifact — the
            # original snapshot, every audit event, the final dispositions with
            # their justifications/authorities, and both the raw and adjusted
            # verdicts. Read-only. Behind the JWT authorizer like every other
            # authed route; the dedicated reviewer/approver group + SoD is
            # task 11.
            ("/api/pace/evaluations/{evaluationId}/audit-trail",
                apigw.HttpMethod.GET,
                "GetAuditTrailInteg", "GetAuditTrailFn"),
            ("/api/pace/evaluations/{evaluationId}",
                apigw.HttpMethod.DELETE,
                "DeleteEvalInteg", "DeleteEvalFn"),
            # Per-finding adjudication (pace-review-and-adjudication task 5.2):
            # accept/edit/dismiss a single finding. Behind the JWT authorizer
            # like every other authed route; the dedicated reviewer/approver
            # group + SoD is task 11.
            ("/api/pace/evaluations/{evaluationId}/findings/{findingId}",
                apigw.HttpMethod.PATCH,
                "PatchFindingInteg", "PatchFindingFn"),
            # Approval gate (pace-review-and-adjudication task 7.1): the ONLY
            # path to publication. Gates on all-dispositioned + no-open-flags +
            # separation-of-duties and records the approver, then async-invokes
            # the ProcessApproval worker (which remediates the open gaps and
            # publishes the adjudicated posture) and returns 202 — the
            # remediation Bedrock call exceeds the 29s HTTP cap (async-split
            # #SPLIT). Behind the JWT authorizer like every other authed route;
            # the dedicated reviewer/approver group is task 11.
            ("/api/pace/evaluations/{evaluationId}/approve",
                apigw.HttpMethod.POST,
                "ApproveEvalInteg", "ApproveEvalFn"),
            # Evaluation-level review actions (pace-review-and-adjudication
            # tasks 7.2 / 7.3 / 7.4). NONE of these publish — only the approve
            # gate above does. Behind the JWT authorizer like every other authed
            # route; the dedicated reviewer/approver group + SoD is task 11.
            #   - Send Back: return to assessment, retain history, no publish
            #     (distinct from the per-finding Reject/dismiss on PATCH findings)
            #   - Override: set an explicit headline verdict + justification,
            #     raw + adjusted preserved underneath, no publish
            #   - Note: session-level documentation, no verdict/finding effect
            ("/api/pace/evaluations/{evaluationId}/send-back",
                apigw.HttpMethod.POST,
                "SendBackEvalInteg", "SendBackEvalFn"),
            ("/api/pace/evaluations/{evaluationId}/override",
                apigw.HttpMethod.POST,
                "OverrideVerdictInteg", "OverrideVerdictFn"),
            ("/api/pace/evaluations/{evaluationId}/note",
                apigw.HttpMethod.POST,
                "AddReviewNoteInteg", "AddReviewNoteFn"),
            ("/api/pace/audit", apigw.HttpMethod.GET,
                "ListAuditInteg", "ListAuditFn"),
            ("/api/pace/evaluations/stats", apigw.HttpMethod.GET,
                "EvalStatsInteg", "EvalStatsFn"),
        ]

        for path, method, integ_label, fn_key in authed:
            api.add_routes(
                path=path,
                methods=[method],
                integration=integ(integ_label, self.functions[fn_key]),
                authorizer=jwt_authorizer,
            )

        self.api_url = api.url
        self.api_id = api.api_id
        CfnOutput(self, "PaceApiUrl", value=api.url or "")
