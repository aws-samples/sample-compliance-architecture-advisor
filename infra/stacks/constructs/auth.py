from aws_cdk import (
    aws_iam as iam,
    aws_lambda as _lambda,
    Duration,
)
from constructs import Construct


class AuthConstruct(Construct):
    """Cognito-only authentication for the public FORGE sample.

    The public sample deliberately supports only administrator-created Cognito
    users. It does not package an LDAP bridge, an Active Directory dependency,
    or an external identity-provider integration. API Gateway remains the
    authorization boundary for issued Cognito JWTs.
    """

    def __init__(
        self,
        scope: Construct,
        id: str,
        config: dict,
        lambda_vpc_config: dict,
        user_pool,
        app_client,
    ):
        super().__init__(scope, id)
        del lambda_vpc_config

        auth_cfg = config.get("auth", {})
        provider = auth_cfg.get("provider", "cognito")
        if provider != "cognito":
            raise ValueError(
                "The public FORGE sample supports only auth.provider: cognito"
            )

        self.user_pool = user_pool
        self.app_client = app_client
        self.provider = "cognito"
        self.auth_ldap_fn = None

        login_env = {
            "USER_POOL_ID": user_pool.user_pool_id,
            "CLIENT_ID": app_client.user_pool_client_id,
            "ALLOWED_ORIGIN": config.get("frontend", {}).get(
                "allowed_origin", ""
            ),
            "AUTH_PROVIDER": "cognito",
            "EMAIL_GROUP_MAP": auth_cfg.get("email_group_map", ""),
        }
        login_policies = [
            iam.PolicyStatement(
                actions=[
                    "cognito-idp:AdminInitiateAuth",
                    "cognito-idp:AdminAddUserToGroup",
                    "cognito-idp:AdminListGroupsForUser",
                ],
                resources=[user_pool.user_pool_arn],
            ),
        ]

        self.auth_login_fn = _lambda.Function(
            self,
            "AuthLoginFn",
            runtime=_lambda.Runtime.PYTHON_3_12,
            handler="index.handler",
            code=_lambda.Code.from_asset("../backend/architect/auth_login"),
            timeout=Duration.seconds(30),
            memory_size=256,
            environment=login_env,
            initial_policy=login_policies,
        )
