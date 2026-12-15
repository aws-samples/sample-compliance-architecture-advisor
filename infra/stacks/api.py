import aws_cdk as cdk
from aws_cdk import (
    aws_apigatewayv2 as apigw,
    aws_apigatewayv2_integrations as integrations,
    aws_apigatewayv2_authorizers as authorizers,
    aws_apigateway as apigw_v1,
    aws_ec2 as ec2,
    aws_elasticloadbalancingv2 as elbv2,
    aws_elasticloadbalancingv2_targets as targets,
    aws_wafv2 as wafv2,
    aws_iam as iam,
    CfnOutput,
)
from constructs import Construct
from .constructs.auth import AuthConstruct
from .constructs.compute import ComputeConstruct
from .constructs.key_grants import grant_data_key
from .constructs.http_api_hardening import (
    DEFAULT_LOGIN_BURST_LIMIT,
    DEFAULT_LOGIN_RATE_LIMIT,
    harden_http_api,
)
from .constructs.monitoring import MonitoringConstruct


class ArchitectApiStack(cdk.Stack):
    """ArchitectIQ API + compute. Phase 1 keeps the route shapes
    intact; Phase 2 prefixes them with /api/architect/ and folds them
    into a shared HTTP API alongside PaceApiStack.
    """

    def __init__(
        self, scope: Construct, id: str,
        kb_stack, shared_stack, config: dict, **kwargs,
    ):
        super().__init__(scope, id, **kwargs)

        is_private = config.get("features", {}).get("private_api", False)

        # VPC setup for private deployment
        vpc = None
        lambda_vpc_config = {}
        if is_private:
            network_cfg = config.get("network", {})
            vpc_id = network_cfg.get("vpc_id")
            if vpc_id:
                vpc = ec2.Vpc.from_lookup(
                    self, "Vpc", vpc_id=vpc_id,
                )
            else:
                vpc = ec2.Vpc(
                    self, "Vpc",
                    ip_addresses=ec2.IpAddresses.cidr(
                        network_cfg.get("vpc_cidr", "10.0.0.0/16")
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

            # VPC endpoints for AWS services (no NAT needed)
            svc = ec2.InterfaceVpcEndpointAwsService
            vpc.add_interface_endpoint(
                "BedrockEndpoint", service=svc("bedrock-runtime"),
            )
            vpc.add_interface_endpoint(
                "DynamoDBEndpoint", service=svc("dynamodb"),
            )
            vpc.add_interface_endpoint(
                "S3Endpoint", service=svc("s3"),
            )
            vpc.add_interface_endpoint(
                "ExecuteApiEndpoint", service=svc("execute-api"),
            )
            vpc.add_interface_endpoint(
                "LambdaEndpoint", service=svc("lambda"),
            )

            lambda_vpc_config = {
                "vpc": vpc,
                "vpc_subnets": ec2.SubnetSelection(
                    subnet_type=ec2.SubnetType.PRIVATE_ISOLATED
                ),
            }
            self.vpc = vpc

        # Auth construct (Cognito user pool itself lives in SharedStack)
        auth = AuthConstruct(
            self, "Auth",
            config=config,
            lambda_vpc_config=lambda_vpc_config,
            user_pool=shared_stack.user_pool,
            app_client=shared_stack.app_client,
        )
        user_pool = auth.user_pool
        app_client = auth.app_client
        auth_login_fn = auth.auth_login_fn

        # Compute construct (DynamoDB table comes from SharedStack)
        compute = ComputeConstruct(
            self, "Compute",
            config=config,
            kb_stack=kb_stack,
            requests_table=shared_stack.requests_table,
            lambda_vpc_config=lambda_vpc_config,
            shared_stack=shared_stack,
        )
        submit_fn = compute.submit_fn
        get_fn = compute.get_fn
        list_fn = compute.list_fn
        cfn_fn = compute.cfn_fn
        grant_data_key(self, shared_stack)

        allowed_origin = config.get("frontend", {}).get("allowed_origin", "")

        # --- API Gateway: Private REST API or public HTTP API ---
        # The API object itself is carried through to MonitoringConstruct:
        # RestApi (v1) and HttpApi (v2) publish different CloudWatch metric
        # names and dimensions, and only the construct knows which.
        if is_private:
            self.api_url, api = self._create_private_api(
                vpc, user_pool, app_client, config,
                auth_login_fn, submit_fn, get_fn, cfn_fn, list_fn,
            )
        else:
            self.api_url, api = self._create_public_api(
                user_pool, app_client, allowed_origin,
                auth_login_fn, submit_fn, get_fn, cfn_fn, list_fn,
                config=config,
            )

        # Monitoring covers the Cognito login Lambda and workload handlers.
        monitored_fns = {
            "AuthLogin": auth_login_fn,
            "SubmitWorkload": submit_fn,
            "ProcessWorkload": compute.process_fn,
            "GetArchitecture": get_fn,
            "ListRequests": list_fn,
            "GenerateCfn": cfn_fn,
        }
        MonitoringConstruct(
            self, "Monitoring",
            config=config,
            lambda_functions=monitored_fns,
            requests_table=compute.requests_table,
            api=api,
        )

        CfnOutput(self, "ApiUrl", value=self.api_url or "")
        CfnOutput(
            self, "UserPoolId", value=user_pool.user_pool_id,
        )
        CfnOutput(
            self, "AppClientId",
            value=app_client.user_pool_client_id,
        )

    def _create_public_api(
        self, user_pool, app_client, allowed_origin,
        auth_login_fn, submit_fn, get_fn, cfn_fn, list_fn,
        config=None,
    ):
        """Public HTTP API (API Gateway v2) with JWT authorizer.

        Returns (url, api) — the HttpApi object is returned rather than its
        id so MonitoringConstruct can source the v2 metric contract from it.
        """
        api_kwargs = {
            "api_name": "forge-architect-api",
        }
        # The public candidate uses same-origin CloudFront routing. Do not add a
        # wildcard CORS policy when no explicit browser origin is configured.
        # Same-origin requests need no CORS preflight policy, and a later custom
        # origin must be explicitly configured before cross-origin access works.
        if allowed_origin:
            api_kwargs["cors_preflight"] = apigw.CorsPreflightOptions(
                allow_origins=[allowed_origin],
                allow_methods=[
                    apigw.CorsHttpMethod.GET,
                    apigw.CorsHttpMethod.POST,
                    apigw.CorsHttpMethod.OPTIONS,
                ],
                allow_headers=["Content-Type", "Authorization"],
            )
        api = apigw.HttpApi(self, "ArchitectApi", **api_kwargs)

        issuer_url = (
            f"https://cognito-idp.{self.region}.amazonaws.com"
            f"/{user_pool.user_pool_id}"
        )
        jwt_authorizer = authorizers.HttpJwtAuthorizer(
            "CognitoAuthorizer",
            jwt_issuer=issuer_url,
            jwt_audience=[app_client.user_pool_client_id],
        )

        login_integ = integrations.HttpLambdaIntegration(
            "AuthLoginIntegration", auth_login_fn,
        )
        submit_integ = integrations.HttpLambdaIntegration(
            "SubmitIntegration", submit_fn,
        )
        get_integ = integrations.HttpLambdaIntegration(
            "GetIntegration", get_fn,
        )
        cfn_integ = integrations.HttpLambdaIntegration(
            "CfnIntegration", cfn_fn,
        )
        list_integ = integrations.HttpLambdaIntegration(
            "ListIntegration", list_fn,
        )

        api.add_routes(
            path="/auth/login",
            methods=[apigw.HttpMethod.POST],
            integration=login_integ,
        )
        api.add_routes(
            path="/api/architect/workload",
            methods=[apigw.HttpMethod.POST],
            integration=submit_integ,
            authorizer=jwt_authorizer,
        )
        api.add_routes(
            path="/api/architect/architecture/{requestId}",
            methods=[apigw.HttpMethod.GET],
            integration=get_integ,
            authorizer=jwt_authorizer,
        )
        api.add_routes(
            path="/api/architect/generate-cfn",
            methods=[apigw.HttpMethod.POST],
            integration=cfn_integ,
            authorizer=jwt_authorizer,
        )
        api.add_routes(
            path="/api/architect/admin/requests",
            methods=[apigw.HttpMethod.GET],
            integration=list_integ,
            authorizer=jwt_authorizer,
        )

        # F12: an HTTP API cannot take a regional WAF, and CloudFront needs the
        # execute-api endpoint as its origin, so that endpoint is also
        # reachable directly and bypasses the CloudFront WAF. Stage throttling
        # (with a tighter limit on the unauthenticated /auth/login route) is
        # the compensating control. Access logs cover the same stage.
        harden_http_api(
            self, api, config or {},
            throttled_routes={
                "POST /auth/login": (
                    DEFAULT_LOGIN_RATE_LIMIT, DEFAULT_LOGIN_BURST_LIMIT,
                ),
            },
        )

        return api.url, api

    def _create_private_api(
        self, vpc, user_pool, app_client, config,
        auth_login_fn, submit_fn, get_fn, cfn_fn, list_fn,
    ):
        """Private REST API (v1) via VPC endpoint + internal ALB.

        Returns (url, api) — the RestApi object is returned rather than its
        id so MonitoringConstruct can source the v1 metric contract from it
        (`5XXError`/`4XXError` on an `ApiName` dimension, NOT the v2
        `5xx`/`4xx` on `ApiId`).
        """

        # Private REST API (only accessible via VPC endpoint)
        api = apigw_v1.RestApi(
            self, "ArchitectPrivateApi",
            rest_api_name="forge-architect-private-api",
            endpoint_configuration=apigw_v1.EndpointConfiguration(
                types=[apigw_v1.EndpointType.PRIVATE],
                vpc_endpoints=[],
            ),
            policy=iam.PolicyDocument(
                statements=[
                    iam.PolicyStatement(
                        effect=iam.Effect.ALLOW,
                        principals=[iam.AnyPrincipal()],
                        actions=["execute-api:Invoke"],
                        resources=["execute-api:/*"],
                    ),
                    iam.PolicyStatement(
                        effect=iam.Effect.DENY,
                        principals=[iam.AnyPrincipal()],
                        actions=["execute-api:Invoke"],
                        resources=["execute-api:/*"],
                        conditions={
                            "StringNotEquals": {
                                "aws:sourceVpc": vpc.vpc_id,
                            },
                        },
                    ),
                ]
            ),
            deploy_options=apigw_v1.StageOptions(
                stage_name="prod",
            ),
        )

        # Cognito authorizer for REST API
        cognito_authorizer = apigw_v1.CognitoUserPoolsAuthorizer(
            self, "CognitoAuth",
            cognito_user_pools=[user_pool],
        )

        cognito_auth_opts = {
            "authorizer": cognito_authorizer,
            "authorization_type": apigw_v1.AuthorizationType.COGNITO,
        }

        # Routes
        auth_resource = (
            api.root.add_resource("auth").add_resource("login")
        )
        auth_resource.add_method(
            "POST", apigw_v1.LambdaIntegration(auth_login_fn),
        )

        api_root = api.root.add_resource("api").add_resource("architect")

        workload_resource = api_root.add_resource("workload")
        workload_resource.add_method(
            "POST",
            apigw_v1.LambdaIntegration(submit_fn),
            **cognito_auth_opts,
        )

        arch_resource = (
            api_root.add_resource("architecture")
            .add_resource("{requestId}")
        )
        arch_resource.add_method(
            "GET",
            apigw_v1.LambdaIntegration(get_fn),
            **cognito_auth_opts,
        )

        cfn_resource = api_root.add_resource("generate-cfn")
        cfn_resource.add_method(
            "POST",
            apigw_v1.LambdaIntegration(cfn_fn),
            **cognito_auth_opts,
        )

        admin_resource = (
            api_root.add_resource("admin").add_resource("requests")
        )
        admin_resource.add_method(
            "GET",
            apigw_v1.LambdaIntegration(list_fn),
            **cognito_auth_opts,
        )

        # Internal ALB (no internet-facing)
        alb_sg = ec2.SecurityGroup(
            self, "AlbSg",
            vpc=vpc,
            description="Internal ALB SG",
            allow_all_outbound=True,
        )
        waf_cfg = config.get("waf", {})
        for cidr in waf_cfg.get("allowed_cidrs", ["10.0.0.0/8"]):
            alb_sg.add_ingress_rule(
                ec2.Peer.ipv4(cidr),
                ec2.Port.tcp(443),
                f"Allow HTTPS from {cidr}",
            )

        alb = elbv2.ApplicationLoadBalancer(
            self, "InternalAlb",
            vpc=vpc,
            internet_facing=False,
            security_group=alb_sg,
            vpc_subnets=ec2.SubnetSelection(
                subnet_type=ec2.SubnetType.PRIVATE_ISOLATED,
            ),
        )

        # An HTTPS listener REQUIRES at least one certificate. Private
        # deployments must provide network.certificate_arn; fail closed
        # rather than silently serving an unencrypted endpoint.
        cert_arn = config.get("network", {}).get("certificate_arn", "")
        if not cert_arn:
            raise ValueError(
                "Private deployments require network.certificate_arn. "
                "Plaintext HTTP listeners are not supported."
            )
        listener = alb.add_listener(
            "HttpsListener",
            port=443,
            protocol=elbv2.ApplicationProtocol.HTTPS,
            certificates=[
                elbv2.ListenerCertificate.from_arn(cert_arn)
            ],
            default_action=elbv2.ListenerAction.fixed_response(
                404,
                content_type="application/json",
                message_body='{"error":"not found"}',
            ),
        )

        no_hc = elbv2.HealthCheck(enabled=False)
        listener.add_targets(
            "SubmitTarget",
            targets=[targets.LambdaTarget(submit_fn)],
            conditions=[
                elbv2.ListenerCondition.path_patterns(
                    ["/api/architect/workload"]
                )
            ],
            priority=10, health_check=no_hc,
        )
        listener.add_targets(
            "GetTarget",
            targets=[targets.LambdaTarget(get_fn)],
            conditions=[
                elbv2.ListenerCondition.path_patterns(
                    ["/api/architect/architecture/*"]
                )
            ],
            priority=20, health_check=no_hc,
        )
        listener.add_targets(
            "CfnTarget",
            targets=[targets.LambdaTarget(cfn_fn)],
            conditions=[
                elbv2.ListenerCondition.path_patterns(
                    ["/api/architect/generate-cfn"]
                )
            ],
            priority=30, health_check=no_hc,
        )
        listener.add_targets(
            "ListTarget",
            targets=[targets.LambdaTarget(list_fn)],
            conditions=[
                elbv2.ListenerCondition.path_patterns(
                    ["/api/architect/admin/requests"]
                )
            ],
            priority=40, health_check=no_hc,
        )
        listener.add_targets(
            "AuthTarget",
            targets=[targets.LambdaTarget(auth_login_fn)],
            conditions=[
                elbv2.ListenerCondition.path_patterns(
                    ["/auth/login"]
                )
            ],
            priority=50, health_check=no_hc,
        )

        # WAF WebACL on the ALB
        if waf_cfg.get("enabled", True):
            ip_set = wafv2.CfnIPSet(
                self, "AllowedIpSet",
                addresses=[
                    f"{c}"
                    for c in waf_cfg.get(
                        "allowed_cidrs", ["10.0.0.0/8"]
                    )
                ],
                ip_address_version="IPV4",
                scope="REGIONAL",
                name="Forge-AllowedCIDRs",
            )

            ipset_ref = (
                wafv2.CfnWebACL.IPSetReferenceStatementProperty(
                    arn=ip_set.attr_arn,
                )
            )

            vis_allow = (
                wafv2.CfnWebACL.VisibilityConfigProperty(
                    cloud_watch_metrics_enabled=True,
                    metric_name="AllowInternalCIDRs",
                    sampled_requests_enabled=True,
                )
            )

            vis_rate = (
                wafv2.CfnWebACL.VisibilityConfigProperty(
                    cloud_watch_metrics_enabled=True,
                    metric_name="RateLimit",
                    sampled_requests_enabled=True,
                )
            )

            web_acl = wafv2.CfnWebACL(
                self, "WebAcl",
                default_action=(
                    wafv2.CfnWebACL.DefaultActionProperty(block={})
                ),
                scope="REGIONAL",
                name="Forge-Private-WAF",
                visibility_config=(
                    wafv2.CfnWebACL.VisibilityConfigProperty(
                        cloud_watch_metrics_enabled=True,
                        metric_name="ForgePrivateWAF",
                        sampled_requests_enabled=True,
                    )
                ),
                # Rule order matters (#91). WAF evaluates by ascending
                # priority and an `allow` action is TERMINATING, so the
                # allowlist must come SECOND: with the allow rule at
                # priority 1, every allowlisted IP short-circuited
                # evaluation and the rate limit never applied to the only
                # traffic that could reach the ALB (everything else is
                # already denied by the default block action) — i.e. the
                # rate-limit rule was dead. Rate-limit first, then allow.
                rules=[
                    wafv2.CfnWebACL.RuleProperty(
                        name="RateLimit",
                        priority=1,
                        action=(
                            wafv2.CfnWebACL.RuleActionProperty(
                                block={},
                            )
                        ),
                        statement=wafv2.CfnWebACL.StatementProperty(
                            rate_based_statement=(
                                wafv2.CfnWebACL
                                .RateBasedStatementProperty(
                                    limit=waf_cfg.get(
                                        "rate_limit", 2000
                                    ),
                                    aggregate_key_type="IP",
                                )
                            ),
                        ),
                        visibility_config=vis_rate,
                    ),
                    wafv2.CfnWebACL.RuleProperty(
                        name="AllowInternalCIDRs",
                        priority=2,
                        action=(
                            wafv2.CfnWebACL.RuleActionProperty(
                                allow={},
                            )
                        ),
                        statement=(
                            wafv2.CfnWebACL.StatementProperty(
                                ip_set_reference_statement=ipset_ref,
                            )
                        ),
                        visibility_config=vis_allow,
                    ),
                ],
            )

            wafv2.CfnWebACLAssociation(
                self, "WebAclAssociation",
                resource_arn=alb.load_balancer_arn,
                web_acl_arn=web_acl.attr_arn,
            )

        self.alb = alb
        CfnOutput(
            self, "AlbDnsName",
            value=alb.load_balancer_dns_name,
        )

        return f"https://{alb.load_balancer_dns_name}", api
