import aws_cdk as cdk
from aws_cdk import (
    aws_s3 as s3,
    aws_cognito as cognito,
    aws_dynamodb as dynamodb,
    aws_bedrock as bedrock,
    aws_kms as kms,
    CfnOutput,
    RemovalPolicy,
    Duration,
)
from constructs import Construct


def is_prod_config(config: dict) -> bool:
    """True for prod-class deployments, where stateful stores must survive
    a stack destroy/replace.

    Keyed off the deployment config's `tags.Environment`: `production`
    (commercial/govcloud/iso/private) → retain data; anything else
    (e.g. `dev` on example-own-account) → destroy on teardown so a
    throwaway/own-account stack cleans up fully. An explicit
    `retain_data: true|false` at the config root overrides the heuristic.
    """
    override = config.get("retain_data")
    if isinstance(override, bool):
        return override
    return config.get("tags", {}).get("Environment") == "production"


class SharedStack(cdk.Stack):
    """Shared resources used across PACE, ArchitectIQ, and Frontend stacks.

    Owns the single Cognito user pool (with internal/customer groups), the
    single DynamoDB table (single-table design across both products), and
    the S3 buckets for policies (KB data source) and CFN templates.
    """

    def __init__(
        self,
        scope: Construct,
        id: str,
        config: dict,
        **kwargs,
    ):
        super().__init__(scope, id, **kwargs)

        auth_cfg = config.get("auth", {})
        provider = auth_cfg.get("provider", "cognito")
        if provider != "cognito":
            raise ValueError(
                "The public FORGE sample supports only auth.provider: cognito"
            )

        # Prod-class deployments retain their data-bearing resources on a
        # stack destroy/replace so a teardown or logical-id change can't
        # wipe compliance evaluations, the audit log, or user identities
        # (#29). Dev/own-account configs keep DESTROY for clean teardown.
        prod = is_prod_config(config)
        stateful_removal = (
            RemovalPolicy.RETAIN if prod else RemovalPolicy.DESTROY
        )
        # auto_delete_objects spins up a custom resource that empties the
        # bucket on delete — the exact opposite of RETAIN, and CDK warns
        # when the two are combined. Only enable it when we're destroying.
        auto_delete = not prod

        # --- Data-protection baseline (#39/#124) ---
        # PITR, versioning, SSL-enforcement, and access logging are
        # standard NIST 800-171 / FedRAMP controls. On by default for
        # prod-class configs; a data_protection block can override each,
        # and data_protection.cmk: true provisions a customer-managed KMS
        # key (with rotation) for the table + buckets in compliance
        # partitions. Dev/own-account stays lean (AWS-managed keys, no
        # PITR/logging) unless explicitly turned on.
        dp = config.get("data_protection", {})
        dp_enabled = dp.get("enabled", prod)
        use_cmk = dp.get("cmk", False)

        self.data_key = None
        if use_cmk:
            self.data_key = kms.Key(
                self, "DataKey",
                description="FORGE CMK for DynamoDB + S3 at rest",
                enable_key_rotation=True,
                removal_policy=stateful_removal,
            )

        # Dedicated access-log bucket for the data buckets (server access
        # logs can't point at a bucket that's itself SSE-KMS, so this one
        # stays S3-managed and is not itself access-logged).
        self.access_log_bucket = None
        if dp_enabled:
            self.access_log_bucket = s3.Bucket(
                self, "AccessLogBucket",
                removal_policy=stateful_removal,
                auto_delete_objects=auto_delete,
                encryption=s3.BucketEncryption.S3_MANAGED,
                block_public_access=s3.BlockPublicAccess.BLOCK_ALL,
                enforce_ssl=True,
                object_ownership=s3.ObjectOwnership.BUCKET_OWNER_PREFERRED,
                lifecycle_rules=[
                    s3.LifecycleRule(expiration=Duration.days(365)),
                ],
            )

        def _bucket_kwargs(log_prefix):
            """Shared S3 hardening applied to the data buckets."""
            kw = dict(
                removal_policy=stateful_removal,
                auto_delete_objects=auto_delete,
                block_public_access=s3.BlockPublicAccess.BLOCK_ALL,
            )
            if dp_enabled:
                kw["enforce_ssl"] = True
                kw["versioned"] = True
                if self.access_log_bucket is not None:
                    kw["server_access_logs_bucket"] = self.access_log_bucket
                    kw["server_access_logs_prefix"] = log_prefix
            if self.data_key is not None:
                kw["encryption"] = s3.BucketEncryption.KMS
                kw["encryption_key"] = self.data_key
            else:
                kw["encryption"] = s3.BucketEncryption.S3_MANAGED
            return kw

        # --- Cognito User Pool (shared across PACE + ArchitectIQ) ---
        # Username-only sign-in. Cognito forbids changing AliasAttributes
        # on an existing pool, and the live pool was created username-only
        # — so this MUST stay username-only or the stack update fails with
        # "Updates are not allowed for property - AliasAttributes". None of
        # the auth providers need email as a sign-in alias: cognito uses
        # admin-created usernames, ldap mints a username shadow, and
        # identity-center federates via SAML attribute mapping.
        self.user_pool = cognito.UserPool(
            self, "UserPool",
            user_pool_name="Forge-UserPool",
            self_sign_up_enabled=False,
            sign_in_aliases=cognito.SignInAliases(username=True),
            removal_policy=stateful_removal,
        )

        # Identity Center federation: register a SAML IdP on the pool and
        # map its attributes onto Cognito. The IdP metadata comes from the
        # Identity Center-created application (config.auth.saml_metadata_url
        # or an inline metadata document).
        supported_idps = [
            cognito.UserPoolClientIdentityProvider.COGNITO,
        ]
        if provider == "identity-center":
            saml_metadata_url = auth_cfg.get("saml_metadata_url", "")
            saml_metadata_doc = auth_cfg.get("saml_metadata_document", "")
            if saml_metadata_url:
                metadata = cognito.UserPoolIdentityProviderSamlMetadata.url(
                    saml_metadata_url
                )
            elif saml_metadata_doc:
                metadata = cognito.UserPoolIdentityProviderSamlMetadata.file(
                    saml_metadata_doc
                )
            else:
                raise ValueError(
                    "auth.provider=identity-center requires "
                    "auth.saml_metadata_url or auth.saml_metadata_document"
                )
            self.saml_idp = cognito.UserPoolIdentityProviderSaml(
                self, "IdentityCenterSaml",
                user_pool=self.user_pool,
                name="IdentityCenter",
                metadata=metadata,
                attribute_mapping=cognito.AttributeMapping(
                    email=cognito.ProviderAttribute.other(
                        "email"
                    ),
                ),
            )
            supported_idps.append(
                cognito.UserPoolClientIdentityProvider.custom(
                    "IdentityCenter"
                )
            )

        # App client. For identity-center we add the OAuth code flow +
        # callback URLs so the hosted UI can redirect back to the SPA.
        client_kwargs = {
            "user_pool_client_name": "Forge-AppClient",
            "auth_flows": cognito.AuthFlow(admin_user_password=True),
            "generate_secret": False,
            "supported_identity_providers": supported_idps,
        }
        if provider == "identity-center":
            callback_base = auth_cfg.get("callback_base_url", "")
            callbacks = []
            logouts = []
            if callback_base:
                base = callback_base.rstrip("/")
                callbacks = [
                    f"{base}/evaluate/auth/callback",
                    f"{base}/architect/auth/callback",
                ]
                logouts = [f"{base}/evaluate/", f"{base}/architect/"]
            client_kwargs["o_auth"] = cognito.OAuthSettings(
                flows=cognito.OAuthFlows(authorization_code_grant=True),
                scopes=[
                    cognito.OAuthScope.OPENID,
                    cognito.OAuthScope.EMAIL,
                    cognito.OAuthScope.PROFILE,
                ],
                callback_urls=callbacks or None,
                logout_urls=logouts or None,
            )

        self.app_client = self.user_pool.add_client(
            "AppClient", **client_kwargs,
        )

        # Hosted-UI domain — required for the identity-center redirect
        # flow. Domain prefix comes from config (must be globally unique).
        self.user_pool_domain = None
        if provider == "identity-center":
            domain_prefix = auth_cfg.get("hosted_ui_domain_prefix", "")
            if not domain_prefix:
                raise ValueError(
                    "auth.provider=identity-center requires "
                    "auth.hosted_ui_domain_prefix (globally unique)"
                )
            self.user_pool_domain = self.user_pool.add_domain(
                "HostedUiDomain",
                cognito_domain=cognito.CognitoDomainOptions(
                    domain_prefix=domain_prefix,
                ),
            )

        # Groups for access control. Internal users land in forge-internal,
        # customer users in forge-customer.
        cognito.CfnUserPoolGroup(
            self, "InternalGroup",
            user_pool_id=self.user_pool.user_pool_id,
            group_name="forge-internal",
            description="Internal architects: PACE + Architect (admin)",
            precedence=1,
        )
        cognito.CfnUserPoolGroup(
            self, "CustomerGroup",
            user_pool_id=self.user_pool.user_pool_id,
            group_name="forge-customer",
            description="Customer users: Architect UI only",
            precedence=10,
        )
        # PACE administrators — backed by the AD `pace` group via the
        # auth_login Lambda's GROUP_MAP. Only members can sign in to PACE.
        cognito.CfnUserPoolGroup(
            self, "PaceAdminGroup",
            user_pool_id=self.user_pool.user_pool_id,
            group_name="forge-pace-admin",
            description="PACE administrators (compliance UI access)",
            precedence=2,
        )
        # PACE reviewers/approvers (pace-review-and-adjudication task 11,
        # Req 10.1) — the HIGHER-privilege role that may adjudicate and
        # approve an evaluation, DISTINCT from forge-pace-admin (which
        # merely runs evaluations). The review/adjudication and approval
        # handlers enforce membership in THIS group server-side against the
        # verified JWT claims, and separation of duties keeps the sole
        # runner from self-approving. Optionally AD-backed via the
        # auth_login Lambda's GROUP_MAP (config `auth.reviewer_group`); when
        # that AD group is not configured the Cognito group still EXISTS, so
        # a cognito-provider deployment can assign it to a reviewer manually.
        cognito.CfnUserPoolGroup(
            self, "PaceReviewerGroup",
            user_pool_id=self.user_pool.user_pool_id,
            group_name="forge-pace-reviewer",
            description=(
                "PACE reviewers/approvers — may adjudicate and approve "
                "evaluations (separation of duties from forge-pace-admin)"
            ),
            precedence=2,
        )

        # --- DynamoDB single-table ---
        # PK/SK patterns:
        #   EVALUATION#{evaluationId} / METADATA | RESULTS  -- PACE evals
        #   POLICY#{policyId}         / METADATA            -- PACE policies
        #   FRAMEWORK#{id}            / METADATA            -- PACE frameworks
        #   AUDIT#{timestamp}         / {userId}            -- audit log
        #   REQ#{requestId}           / METADATA            -- Architect reqs
        #   USER#{userId}             / PROFILE             -- profiles
        # GSI1 lets list-* handlers query by entity type:
        #   GSI1PK = "EVALUATION" / "POLICY" / "AUDIT" / "REQ" / ...
        #   GSI1SK = "META#{timestamp}"
        self.table = dynamodb.Table(
            self, "ForgeTable",
            partition_key=dynamodb.Attribute(
                name="PK", type=dynamodb.AttributeType.STRING,
            ),
            sort_key=dynamodb.Attribute(
                name="SK", type=dynamodb.AttributeType.STRING,
            ),
            billing_mode=dynamodb.BillingMode.PAY_PER_REQUEST,
            removal_policy=stateful_removal,
            deletion_protection=prod,
            # PITR for the audit + compliance data (#39). CMK encryption
            # when data_protection.cmk is set, else AWS-owned keys.
            point_in_time_recovery=dp_enabled,
            encryption=(
                dynamodb.TableEncryption.CUSTOMER_MANAGED
                if self.data_key is not None
                else dynamodb.TableEncryption.DEFAULT
            ),
            encryption_key=self.data_key,
        )
        self.table.add_global_secondary_index(
            index_name="GSI1",
            partition_key=dynamodb.Attribute(
                name="GSI1PK", type=dynamodb.AttributeType.STRING,
            ),
            sort_key=dynamodb.Attribute(
                name="GSI1SK", type=dynamodb.AttributeType.STRING,
            ),
        )

        # Compatibility alias used by ArchitectIQ ComputeConstruct.
        self.requests_table = self.table

        # --- S3 buckets ---
        # Policy bucket: KB data sources (compliance frameworks,
        # approved-services, validated-services produced by PACE,
        # pricing-and-discounts.md).
        self.policy_bucket = s3.Bucket(
            self, "PolicyBucket",
            **_bucket_kwargs("policy-bucket/"),
        )

        # CFN template bucket: ArchitectIQ-generated CloudFormation
        # templates that customers download.
        self.cfn_bucket = s3.Bucket(
            self, "CfnTemplateBucket",
            **_bucket_kwargs("cfn-bucket/"),
        )

        # --- Bedrock Guardrail (#30) ---
        # The advertised hallucination/PII control. Both backends already
        # read GUARDRAIL_ID/GUARDRAIL_VERSION from env and apply the
        # guardrail when the ID is non-empty — but no guardrail resource
        # existed, and config's guardrail_id was always "". Create it here
        # (gated on features.bedrock_guardrails) so its real ID flows to
        # the Lambdas. self.guardrail_id is "" when the feature is off.
        self.guardrail_id = ""
        self.guardrail_version = ""
        if config.get("features", {}).get("bedrock_guardrails"):
            bedrock_cfg = config.get("bedrock", {})

            # Rollout mode (#30 follow-up). "monitor" = detect-and-report
            # only: every filter runs and its finding lands in the trace,
            # but nothing is blocked or anonymized, so a first deploy
            # can't alter or block a legitimate eval/workload. "enforce"
            # = BLOCK/ANONYMIZE. Flip via bedrock.guardrail_mode in the
            # deployment YAML and redeploy — no code change.
            mode = bedrock_cfg.get("guardrail_mode", "monitor")
            monitor = mode != "enforce"
            content_action = "NONE" if monitor else "BLOCK"
            pii_action = "NONE" if monitor else "ANONYMIZE"

            guardrail_kwargs = dict(
                name="forge-guardrail",
                description=(
                    f"FORGE content/PII/denied-topic filters ({mode} mode) "
                    "for PACE evaluations and ArchitectIQ recommendations."
                ),
                blocked_input_messaging=(
                    "This request was blocked by FORGE's content policy."
                ),
                blocked_outputs_messaging=(
                    "This response was blocked by FORGE's content policy."
                ),
                # Prompt-injection / jailbreak + harmful content filters.
                # In monitor mode the actions are NONE (detect only).
                content_policy_config=bedrock.CfnGuardrail.ContentPolicyConfigProperty(
                    filters_config=[
                        bedrock.CfnGuardrail.ContentFilterConfigProperty(
                            type=t, input_strength="HIGH",
                            output_strength="HIGH",
                            input_action=content_action,
                            output_action=content_action,
                        )
                        for t in (
                            "SEXUAL", "VIOLENCE", "HATE", "INSULTS",
                            "MISCONDUCT",
                        )
                    ] + [
                        # PROMPT_ATTACK is input-only per the Bedrock API.
                        bedrock.CfnGuardrail.ContentFilterConfigProperty(
                            type="PROMPT_ATTACK", input_strength="HIGH",
                            output_strength="NONE",
                            input_action=content_action,
                        ),
                    ],
                ),
                # PII that could ride in a policy doc or workload
                # description. Monitor mode detects only (action NONE);
                # enforce mode anonymizes.
                sensitive_information_policy_config=bedrock.CfnGuardrail.SensitiveInformationPolicyConfigProperty(
                    pii_entities_config=[
                        bedrock.CfnGuardrail.PiiEntityConfigProperty(
                            type=t, action=pii_action,
                            input_action=pii_action,
                            output_action=pii_action,
                        )
                        for t in (
                            "EMAIL", "PHONE", "US_SOCIAL_SECURITY_NUMBER",
                            "CREDIT_DEBIT_CARD_NUMBER", "PASSWORD",
                            "AWS_SECRET_KEY", "AWS_ACCESS_KEY",
                        )
                    ],
                ),
            )

            # Contextual grounding can only act by blocking — there is no
            # detect-only action for it — so we only attach it in enforce
            # mode. In monitor mode we leave it off rather than have it
            # silently blocking while everything else observes.
            if not monitor:
                guardrail_kwargs["contextual_grounding_policy_config"] = (
                    bedrock.CfnGuardrail.ContextualGroundingPolicyConfigProperty(
                        filters_config=[
                            bedrock.CfnGuardrail.ContextualGroundingFilterConfigProperty(
                                type="GROUNDING",
                                threshold=bedrock_cfg.get(
                                    "grounding_threshold", 0.7,
                                ),
                            ),
                            bedrock.CfnGuardrail.ContextualGroundingFilterConfigProperty(
                                type="RELEVANCE",
                                threshold=bedrock_cfg.get(
                                    "relevance_threshold", 0.6,
                                ),
                            ),
                        ],
                    )
                )

            guardrail = bedrock.CfnGuardrail(
                self, "BedrockGuardrail", **guardrail_kwargs,
            )
            self.guardrail_id = guardrail.attr_guardrail_id
            self.guardrail_version = guardrail.attr_version
            CfnOutput(self, "GuardrailId", value=self.guardrail_id)
            CfnOutput(
                self, "GuardrailVersion", value=self.guardrail_version,
            )

        # --- Outputs ---
        CfnOutput(self, "UserPoolId", value=self.user_pool.user_pool_id)
        CfnOutput(
            self, "AppClientId",
            value=self.app_client.user_pool_client_id,
        )
        CfnOutput(self, "TableName", value=self.table.table_name)
        CfnOutput(
            self, "PolicyBucketName", value=self.policy_bucket.bucket_name,
        )
        CfnOutput(
            self, "CfnBucketName", value=self.cfn_bucket.bucket_name,
        )
        # Hosted-UI base URL for the identity-center redirect flow. Empty
        # for other providers. The deploy script reads this into the SPA
        # build (VITE_HOSTED_UI_URL) so the "Sign in with SSO" button
        # knows where to go.
        if self.user_pool_domain is not None:
            CfnOutput(
                self, "HostedUiUrl",
                value=self.user_pool_domain.base_url(),
            )
