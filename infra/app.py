#!/usr/bin/env python3
import os
import yaml
import aws_cdk as cdk
from aws_cdk import (
    aws_cloudfront as cloudfront,
    aws_lambda as _lambda,
    aws_logs as logs,
)
import jsii
from constructs import IConstruct

from stacks.shared import SharedStack
from stacks.knowledge_base import KnowledgeBaseStack
from stacks.api import ArchitectApiStack
from stacks.pace_api import PaceApiStack
from stacks.frontend import FrontendStack


@jsii.implements(cdk.IAspect)
class _StripCloudFrontFunctionTags:
    """AWS::CloudFront::Function does not support a Tags property, but the
    app-level `cdk.Tags.of(app).add(...)` tags every taggable-looking
    resource, which produces an invalid template (cfn-lint E3002:
    "'Tags' was unexpected"). This aspect removes the Tags property from
    any CloudFront Function so the synthesized template validates.
    """

    def visit(self, node: IConstruct) -> None:
        if isinstance(node, cdk.CfnResource) and (
            node.cfn_resource_type == "AWS::CloudFront::Function"
        ):
            node.add_property_deletion_override("Tags")


app = cdk.App()

# Load deployment config: `--context config=<name>` reads
# deployments/<name>.yaml. Without it the sandbox config is used, the same
# default as scripts/deploy.sh and the installer.
config_name = app.node.try_get_context("config") or "sandbox"
config_path = os.path.join(
    os.path.dirname(__file__), "deployments", f"{config_name}.yaml",
)
with open(config_path) as f:
    config = yaml.safe_load(f)

env = cdk.Environment(
    account=config.get("account") or os.environ.get("CDK_DEFAULT_ACCOUNT"),
    region=config["region"],
)

# Owns Cognito, DynamoDB, S3 — everything below it consumes these.
shared_stack = SharedStack(
    app, "ForgeShared", env=env, config=config,
)

kb_stack = KnowledgeBaseStack(
    app, "ForgeKnowledgeBase",
    env=env, shared_stack=shared_stack, config=config,
)

architect_api_stack = ArchitectApiStack(
    app, "ForgeArchitectAPI",
    env=env,
    kb_stack=kb_stack,
    shared_stack=shared_stack,
    config=config,
)

pace_api_stack = PaceApiStack(
    app, "ForgePaceAPI",
    env=env,
    shared_stack=shared_stack,
    config=config,
)

frontend_stack = FrontendStack(
    app, "ForgeFrontend",
    env=env,
    api_url=architect_api_stack.api_url,
    pace_api_url=pace_api_stack.api_url,
    config=config,
)

# --- Lambda log retention (all stacks in this app) ---
# Lambda creates its log group on first invoke with no expiry. This aspect
# attaches a LogRetention resource to every Lambda function so the group
# expires after `logging.lambda_log_retention_days` (default 30; allowed
# values below). LogRetention creates the group if it does not exist yet
# and sets the retention if it does.
_RETENTION_DAYS = {
    1: logs.RetentionDays.ONE_DAY,
    7: logs.RetentionDays.ONE_WEEK,
    14: logs.RetentionDays.TWO_WEEKS,
    30: logs.RetentionDays.ONE_MONTH,
    60: logs.RetentionDays.TWO_MONTHS,
    90: logs.RetentionDays.THREE_MONTHS,
    180: logs.RetentionDays.SIX_MONTHS,
    365: logs.RetentionDays.ONE_YEAR,
}
_log_days = int(
    (config.get("logging") or {}).get("lambda_log_retention_days", 30)
)
if _log_days not in _RETENTION_DAYS:
    raise ValueError(
        "logging.lambda_log_retention_days must be one of "
        f"{sorted(_RETENTION_DAYS)}"
    )


@jsii.implements(cdk.IAspect)
class _LambdaLogRetention:
    def __init__(self, retention):
        self._retention = retention

    def visit(self, node: IConstruct) -> None:
        if not isinstance(node, _lambda.Function):
            return
        # Skip the helper function that LogRetention itself creates.
        if "LogRetention" in node.node.path:
            return
        if node.node.try_find_child("ForgeLogRetention") is not None:
            return
        retention = logs.LogRetention(
            node, "ForgeLogRetention",
            log_group_name=f"/aws/lambda/{node.function_name}",
            retention=self._retention,
        )
        retention.node.add_dependency(node)


cdk.Aspects.of(app).add(_LambdaLogRetention(_RETENTION_DAYS[_log_days]))

# --- CloudFront access logs (behind data_protection) ---
# Standard logging needs a bucket with ACLs enabled; the shared access-log
# bucket in shared.py is created that way. It only exists when
# data_protection is enabled.
if shared_stack.access_log_bucket is not None:
    for _node in frontend_stack.node.find_all():
        if isinstance(_node, cloudfront.CfnDistribution):
            _node.add_property_override("DistributionConfig.Logging", {
                "Bucket": (
                    shared_stack.access_log_bucket.bucket_regional_domain_name
                ),
                "Prefix": "cloudfront/",
                "IncludeCookies": False,
            })

# cdk-nag suppressions (applied only under CDK_NAG=1). These are the
# AwsSolutions checks a serverless *sample* deliberately does not meet;
# each carries a reason so the security review sees a documented posture
# rather than a raw failing scan. The shipped sandbox config does not
# enable the data_protection block (see stacks/shared.py); to turn it on,
# use infra/deployments/sandbox-hardened.yaml as a starting point.
if os.environ.get("CDK_NAG") == "1":
    from cdk_nag import NagSuppressions

    _sandbox_suppressions = [
        {"id": "AwsSolutions-L1", "reason":
            "Lambdas run current supported LTS runtimes (nodejs22.x / "
            "python3.12). L1 wants the absolute-latest runtime, which is a "
            "moving target; pinning to supported LTS is deliberate for a "
            "sample."},
        {"id": "AwsSolutions-IAM4", "reason":
            "AWS-managed policies (Lambda basic/VPC execution) are used for "
            "brevity in a sample; a production deployment can swap in "
            "customer-managed least-privilege policies."},
        {"id": "AwsSolutions-IAM5", "reason":
            "Wildcards are scoped and intentional: cross-region Bedrock "
            "inference-profile, foundation-model, guardrail and knowledge-base "
            "ARNs, the table index/* ARN, and S3 object ARNs limited to a "
            "bucket or key prefix (policies/user-uploaded/*, "
            "validated-services/*). Each PACE Lambda has its own role with "
            "only the actions its handler uses. With data_protection.cmk "
            "on, writer and presigner roles also get kms:GenerateDataKey* "
            "and kms:ReEncrypt* from the encrypt/decrypt grant, on the data "
            "key ARN only; read-only roles get kms:Decrypt and roles without "
            "data access get no key grant (key_grants.py). The optional "
            "installer seed grant uses key/* only with the "
            "kms:ResourceAliases condition fixed to alias/forge-data-key. "
            "See inline comments in pace_compute.py and compute.py."},
        {"id": "AwsSolutions-S1", "reason":
            "S3 server access logging is created only when data_protection is "
            "enabled. The shipped sandbox config leaves it off, so this sample "
            "does not log access to the data buckets by default. Enable "
            "data_protection (see deployments/sandbox-hardened.yaml) for "
            "production use."},
        {"id": "AwsSolutions-APIG4", "reason":
            "The HTTP API uses a Cognito JWT authorizer on all data routes. The "
            "health, configuration and /auth/login routes are intentionally "
            "public, because callers have no token before they sign in."},
        {"id": "AwsSolutions-COG1", "reason":
            "Cognito password policy is left at defaults for the sample; "
            "operators set an org policy on deployment."},
        {"id": "AwsSolutions-COG2", "reason":
            "MFA is not enforced in the sample user pool. It is deferred for "
            "the sample and recommended for production; enable it according to "
            "your organization's policy."},
        {"id": "AwsSolutions-COG8", "reason":
            "Cognito advanced security features are not enabled in the sample "
            "user pool. They are deferred for the sample and recommended for "
            "production."},
        {"id": "AwsSolutions-DDB3", "reason":
            "DynamoDB point-in-time recovery is enabled only when "
            "data_protection is enabled. The shipped sandbox config leaves it "
            "off, so the table has no PITR by default. Enable data_protection "
            "(see deployments/sandbox-hardened.yaml) for production use."},
        {"id": "AwsSolutions-CFR1", "reason":
            "CloudFront geo-restriction is not applicable to a public "
            "sample; operators add it as needed."},
        {"id": "AwsSolutions-CFR3", "reason":
            "CloudFront access logging is enabled only when data_protection is "
            "enabled. The shipped sandbox config leaves it off. Enable "
            "data_protection (see deployments/sandbox-hardened.yaml) for "
            "production use."},
        {"id": "AwsSolutions-CFR4", "reason":
            "The default CloudFront certificate is used in the sample; "
            "production deployments attach a custom cert enforcing TLSv1.2+."},
        {"id": "AwsSolutions-CFR7", "reason":
            "Origin access uses an OAI (existing, non-churning) rather than "
            "OAC; documented in frontend.py."},
    ]
    print(
        "CDK_NAG=1 enabled: AwsSolutionsChecks active; applying "
        f"{len(_sandbox_suppressions)} documented suppressions.",
        flush=True,
    )
    for _stack in (
        shared_stack, kb_stack, architect_api_stack,
        pace_api_stack, frontend_stack,
    ):
        NagSuppressions.add_stack_suppressions(
            _stack, _sandbox_suppressions, apply_to_nested_stacks=True,
        )

for key, val in config.get("tags", {}).items():
    cdk.Tags.of(app).add(key, val)
cdk.Tags.of(app).add("auto-delete", "no")

# CloudFront Functions can't carry Tags — strip them after tagging so the
# synthesized template validates (cfn-lint E3002).
cdk.Aspects.of(app).add(_StripCloudFrontFunctionTags())

# Optional security scan (AWS Samples): CDK_NAG=1 attaches the cdk-nag
# AwsSolutions pack so `cdk synth` emits findings for the review ticket's
# "CDK -> cdk_nag" attachment. Off by default so normal deploys are
# unaffected. Run: CDK_NAG=1 cdk synth --context config=sandbox
if os.environ.get("CDK_NAG") == "1":
    from cdk_nag import AwsSolutionsChecks
    cdk.Aspects.of(app).add(AwsSolutionsChecks(verbose=True))

app.synth()
