#!/usr/bin/env python3
import os
import yaml
import aws_cdk as cdk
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

# Load deployment config: cdk deploy --context config=commercial
config_name = app.node.try_get_context("config") or "commercial"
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

# cdk-nag suppressions (applied only under CDK_NAG=1). These are the
# AwsSolutions checks a serverless *sample* deliberately does not meet;
# each carries a reason so the security review sees a documented posture
# rather than a raw failing scan. Production configs (commercial/govcloud/
# private) enable the data-protection controls these note as deferred.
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
            "inference-profile ARNs (foundation-model/*) and the table "
            "index/* ARN. See inline comments in pace_compute.py / "
            "compute.py."},
        {"id": "AwsSolutions-S1", "reason":
            "Server access logging is gated behind data_protection and is "
            "on for production configs; the sandbox omits it to stay lean."},
        {"id": "AwsSolutions-S10", "reason":
            "aws:SecureTransport enforcement is applied in production "
            "configs via the data-protection baseline; sandbox stays "
            "minimal."},
        {"id": "AwsSolutions-APIG1", "reason":
            "Access logging is deferred in the sandbox; production configs "
            "enable it. This is a demo/eval deployment."},
        {"id": "AwsSolutions-APIG4", "reason":
            "The HTTP API uses a Cognito JWT authorizer on all data routes; "
            "the health/config routes are intentionally public."},
        {"id": "AwsSolutions-COG1", "reason":
            "Cognito password policy is left at defaults for the sample; "
            "operators set an org policy on deployment."},
        {"id": "AwsSolutions-COG2", "reason":
            "MFA is not enforced in the sample user pool; a production "
            "deployment should enable it per the operator's policy."},
        {"id": "AwsSolutions-COG8", "reason":
            "Cognito advanced-security is not enabled by default in the "
            "sample; operators enable it in production."},
        {"id": "AwsSolutions-DDB3", "reason":
            "DynamoDB PITR is enabled for production configs via the "
            "data-protection baseline; the sandbox omits it for a clean, "
            "cost-free teardown."},
        {"id": "AwsSolutions-CFR1", "reason":
            "CloudFront geo-restriction is not applicable to a public "
            "sample; operators add it as needed."},
        {"id": "AwsSolutions-CFR3", "reason":
            "CloudFront access logging is deferred in the sandbox; "
            "production configs enable it."},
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
