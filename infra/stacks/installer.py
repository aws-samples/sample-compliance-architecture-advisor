"""
FORGE in-account installer stack.

Deploys ONE thing the customer launches — a CodeBuild project plus a
custom resource that runs it — and that build stands up the full FORGE
application (all five stacks + both UIs) inside the customer's own
account. There is no public S3 bucket anywhere in the path: the FORGE
source travels as a private CDK asset that lands in the customer's own
CDK bootstrap bucket, and CodeBuild pulls the source from there.

Why this exists: FORGE's normal deploy (scripts/deploy.sh) is a
developer-laptop pipeline — esbuild, cdk deploy, vite build, s3 sync.
A self-serve / Innovation Sandbox customer can't run that by hand. This
stack moves the whole pipeline into the account behind a single launch.

Flow:
  cdk deploy (installer)  ->  asset uploaded to the account's bootstrap
  bucket  ->  CodeBuild project created  ->  custom resource starts the
  build and waits  ->  build runs infra/installer/buildspec.yml (the
  deploy.sh equivalent)  ->  stack CREATE_COMPLETE once FORGE is live.

Teardown: delete this stack (removes the CodeBuild project + installer
role), then `cdk destroy --all --context config=sandbox` from a build, or
delete the five Forge* stacks in the console. The sandbox config uses
DESTROY removal so nothing is retained.
"""
import aws_cdk as cdk
from aws_cdk import (
    aws_codebuild as codebuild,
    aws_iam as iam,
    aws_lambda as _lambda,
    aws_logs as logs,
    aws_s3_assets as s3_assets,
    custom_resources as cr,
    CfnOutput,
    CfnParameter,
    Duration,
    RemovalPolicy,
)
from constructs import Construct


# Paths (relative to this file: infra/stacks/installer.py) excluded from
# the source asset. Keeps generated and developer-local content out of what
# CodeBuild unpacks. Mirrors .gitignore intent.
_ASSET_EXCLUDES = [
    ".git",
    "**/.git",
    ".venv",
    "**/.venv",
    "**/.env",
    "**/node_modules",
    "**/dist",
    "**/dist-test",
    "infra/cdk.out",
    "seed/generated",
    "**/__pycache__",
    "**/*.pyc",
]


# Fixed so the build role's trust policy can reference the project ARN
# without a circular dependency on the project resource.
_PROJECT_NAME = "forge-installer"
_DEFAULT_QUALIFIER = "hnb659fds"
# Name of the CDK bootstrap stack that `cdk bootstrap` in the buildspec
# reads. The buildspec does not pass --toolkit-stack-name, so this is the
# CDK default.
_TOOLKIT_STACK_NAME = "CDKToolkit"


class InstallerStack(cdk.Stack):
    def __init__(self, scope: Construct, id: str, **kwargs):
        super().__init__(scope, id, **kwargs)

        seed_param = CfnParameter(
            self, "SeedSampleData",
            type="String",
            allowed_values=["yes", "no"],
            default="no",
            description=(
                "Load the curated FORGE sample dataset after deploy "
                "(9 evaluations + sample workloads). 'no' leaves the "
                "deployment empty."
            ),
        )
        config_param = CfnParameter(
            self, "ForgeConfig",
            type="String",
            default="sandbox",
            description=(
                "Deployment config name under infra/deployments/. "
                "Leave as 'sandbox' for a self-serve install."
            ),
        )

        # --- FORGE source as a private asset (lands in the account's own
        # CDK bootstrap bucket; never public). ---
        # The asset root is the repo root, two levels up from this file.
        source_asset = s3_assets.Asset(
            self, "ForgeSource",
            path="..",  # repo root relative to infra/ (cdk app cwd)
            exclude=_ASSET_EXCLUDES,
        )

        # --- CodeBuild service role ---
        # SECURITY NOTE: the installer runs with effective administrator
        # rights in this account and region. The build runs `cdk deploy`,
        # which assumes the CDK bootstrap deploy role and the
        # CloudFormation execution role created by `cdk bootstrap`. The
        # default execution role carries AdministratorAccess, so anything
        # the build can deploy through it is unrestricted. The statements
        # below limit what the CodeBuild role itself can call directly, but
        # they do not limit what a deployed template can do.
        #
        # Before using this installer outside a throwaway account, consider
        # (1) bootstrapping with a custom execution policy
        # (`cdk bootstrap --cloudformation-execution-policies <policy-arn>`)
        # that covers only the services FORGE uses, and (2) deleting the
        # ForgeInstaller stack once the install finishes, which removes this
        # role and the CodeBuild project.
        #
        # The trust policy only lets CodeBuild assume the role on behalf of
        # this account, and only from the forge-installer project.
        build_role = iam.Role(
            self, "InstallerBuildRole",
            assumed_by=iam.ServicePrincipal(
                "codebuild.amazonaws.com",
                conditions={
                    "StringEquals": {"aws:SourceAccount": self.account},
                    "ArnLike": {
                        "aws:SourceArn": (
                            f"arn:{self.partition}:codebuild:{self.region}:"
                            f"{self.account}:project/{_PROJECT_NAME}"
                        ),
                    },
                },
            ),
            description="Runs the FORGE in-account installer build.",
        )

        # CDK deploys through CloudFormation using the bootstrap roles.
        # Allow assuming only the deploy, file-publishing, lookup and
        # image-publishing roles of the default qualifier in this account
        # and region (exact ARNs, no wildcard prefix). If the account was
        # bootstrapped with a different qualifier, set the
        # "@aws-cdk/core:bootstrapQualifier" context value.
        qualifier = (
            self.node.try_get_context("@aws-cdk/core:bootstrapQualifier")
            or _DEFAULT_QUALIFIER
        )
        build_role.add_to_policy(iam.PolicyStatement(
            sid="AssumeCdkBootstrapRoles",
            actions=["sts:AssumeRole"],
            resources=[
                (
                    f"arn:{self.partition}:iam::{self.account}:role/"
                    f"cdk-{qualifier}-{kind}-role-{self.account}-{self.region}"
                )
                for kind in (
                    "deploy", "file-publishing", "lookup", "image-publishing",
                )
            ],
        ))
        forge_stacks_arn = (
            f"arn:{self.partition}:cloudformation:{self.region}:"
            f"{self.account}:stack/Forge*/*"
        )
        forge_stack_resources = [
            forge_stacks_arn,
            (
                f"arn:{self.partition}:cloudformation:{self.region}:"
                f"{self.account}:changeSet/*"
            ),
        ]
        build_role.add_to_policy(iam.PolicyStatement(
            sid="CloudFormationDriver",
            actions=[
                "cloudformation:CreateStack",
                "cloudformation:UpdateStack",
                "cloudformation:DeleteStack",
                "cloudformation:CreateChangeSet",
                "cloudformation:ExecuteChangeSet",
                "cloudformation:DeleteChangeSet",
                "cloudformation:ContinueUpdateRollback",
                "cloudformation:RollbackStack",
                "cloudformation:TagResource",
                "cloudformation:UntagResource",
            ],
            resources=forge_stack_resources,
        ))
        # Read-only CloudFormation calls the build makes with its own
        # credentials. The post-build steps read Forge stack outputs and
        # resources, and `cdk bootstrap` in the buildspec reads the bootstrap
        # stack (DescribeStacks, GetTemplate) to confirm it is current. Every
        # action here is authorized against a stack ARN, so the statement
        # names the Forge stacks and the bootstrap stack and nothing else.
        build_role.add_to_policy(iam.PolicyStatement(
            sid="CloudFormationInspect",
            actions=[
                "cloudformation:DescribeStacks",
                "cloudformation:DescribeStackEvents",
                "cloudformation:DescribeStackResource",
                "cloudformation:DescribeStackResources",
                "cloudformation:GetTemplate",
                "cloudformation:ListStackResources",
                "cloudformation:DescribeChangeSet",
                "cloudformation:ListChangeSets",
            ],
            resources=[
                forge_stacks_arn,
                (
                    f"arn:{self.partition}:cloudformation:{self.region}:"
                    f"{self.account}:stack/{_TOOLKIT_STACK_NAME}/*"
                ),
            ],
        ))
        # ListStacks and ValidateTemplate take no resource ARN, and
        # GetTemplateSummary needs "*" when it summarizes a template body or
        # URL rather than an existing stack. These are the only
        # CloudFormation actions granted on "*".
        build_role.add_to_policy(iam.PolicyStatement(
            sid="CloudFormationUnscopedRead",
            actions=[
                "cloudformation:ListStacks",
                "cloudformation:ValidateTemplate",
                "cloudformation:GetTemplateSummary",
            ],
            resources=["*"],
        ))
        # Fetch the source asset from the bootstrap bucket.
        source_asset.grant_read(build_role)
        # Post-build UI sync and invalidation. S3 ARNs carry no account ID,
        # so the forge* name pattern alone would match any account's bucket
        # with that prefix. The s3:ResourceAccount condition restricts the
        # statement to buckets owned by this account. The CloudFront
        # distribution ID is unknown until deployment, so invalidation is
        # limited to this account's distributions.
        build_role.add_to_policy(iam.PolicyStatement(
            sid="FrontendAssetSync",
            actions=[
                "s3:ListBucket",
                "s3:GetBucketLocation",
                "s3:GetBucketVersioning",
                "s3:GetObject",
                "s3:PutObject",
                "s3:DeleteObject",
                "s3:AbortMultipartUpload",
                "s3:ListMultipartUploadParts",
            ],
            resources=[
                f"arn:{self.partition}:s3:::forge*",
                f"arn:{self.partition}:s3:::forge*/*",
            ],
            conditions={
                "StringEquals": {"s3:ResourceAccount": self.account},
            },
        ))
        build_role.add_to_policy(iam.PolicyStatement(
            sid="FrontendInvalidation",
            actions=[
                "cloudfront:CreateInvalidation",
                "cloudfront:GetInvalidation",
                "cloudfront:GetDistribution",
            ],
            resources=[
                (
                    f"arn:{self.partition}:cloudfront::{self.account}:"
                    "distribution/*"
                ),
            ],
        ))
        build_role.add_to_policy(iam.PolicyStatement(
            sid="SeedDataAccess",
            actions=[
                "dynamodb:BatchWriteItem",
                "dynamodb:PutItem",
                "dynamodb:UpdateItem",
                "dynamodb:GetItem",
                "dynamodb:Query",
                "dynamodb:Scan",
                "dynamodb:DescribeTable",
            ],
            resources=[
                (
                    f"arn:{self.partition}:dynamodb:{self.region}:"
                    f"{self.account}:table/Forge*"
                ),
                (
                    f"arn:{self.partition}:dynamodb:{self.region}:"
                    f"{self.account}:table/Forge*/index/*"
                ),
            ],
        ))
        # SeedSampleData runs after ForgeShared is deployed. With the hardened
        # config its table and policy bucket use the shared CMK. Scope key use
        # to that key's stable alias; the build role cannot use another key.
        build_role.add_to_policy(iam.PolicyStatement(
            sid="SeedDataKeyAccess",
            actions=[
                "kms:Decrypt",
                "kms:Encrypt",
                "kms:ReEncrypt*",
                "kms:GenerateDataKey*",
                "kms:DescribeKey",
            ],
            resources=[
                f"arn:{self.partition}:kms:{self.region}:{self.account}:key/*",
            ],
            conditions={
                "ForAnyValue:StringEquals": {
                    "kms:ResourceAliases": "alias/forge-data-key",
                },
            },
        ))
        # The CDK CLI checks the bootstrap version in this one parameter. It
        # normally reads it as the deploy or lookup role; this statement
        # covers the CLI's fallback to the build role's own credentials. No
        # other parameter is readable.
        build_role.add_to_policy(iam.PolicyStatement(
            sid="CdkBootstrapVersionRead",
            actions=["ssm:GetParameter", "ssm:GetParameters"],
            resources=[
                f"arn:{self.partition}:ssm:{self.region}:{self.account}:"
                f"parameter/cdk-bootstrap/{qualifier}/version",
            ],
        ))
        # Neither action supports resource-level permissions.
        build_role.add_to_policy(iam.PolicyStatement(
            sid="DeploymentSupport",
            actions=[
                "sts:GetCallerIdentity",
                "ecr:GetAuthorizationToken",
            ],
            resources=["*"],
        ))

        log_group = logs.LogGroup(
            self, "InstallerLogs",
            retention=logs.RetentionDays.ONE_WEEK,
            removal_policy=RemovalPolicy.DESTROY,
        )

        project = codebuild.Project(
            self, "InstallerProject",
            project_name=_PROJECT_NAME,
            role=build_role,
            timeout=Duration.hours(1),
            environment=codebuild.BuildEnvironment(
                build_image=codebuild.LinuxBuildImage.STANDARD_7_0,
                compute_type=codebuild.ComputeType.MEDIUM,
                privileged=False,
            ),
            source=codebuild.Source.s3(
                bucket=source_asset.bucket,
                path=source_asset.s3_object_key,
            ),
            build_spec=codebuild.BuildSpec.from_source_filename(
                "infra/installer/buildspec.yml",
            ),
            logging=codebuild.LoggingOptions(
                cloud_watch=codebuild.CloudWatchLoggingOptions(
                    log_group=log_group,
                ),
            ),
            environment_variables={
                "FORGE_CONFIG": codebuild.BuildEnvironmentVariable(
                    value=config_param.value_as_string,
                ),
                "SEED_SAMPLE_DATA": codebuild.BuildEnvironmentVariable(
                    value=seed_param.value_as_string,
                ),
            },
        )

        # --- Custom resource: start the build and wait for it ---
        # onEvent starts a build and returns its id; isComplete polls the
        # build status until it finishes, failing the stack if the build
        # fails. This makes stack CREATE_COMPLETE mean "FORGE is live".
        on_event = _lambda.Function(
            self, "InstallerTrigger",
            runtime=_lambda.Runtime.PYTHON_3_12,
            handler="index.on_event",
            timeout=Duration.minutes(2),
            code=_lambda.Code.from_inline(_TRIGGER_CODE),
            environment={"PROJECT_NAME": project.project_name},
        )
        is_complete = _lambda.Function(
            self, "InstallerPoll",
            runtime=_lambda.Runtime.PYTHON_3_12,
            handler="index.is_complete",
            timeout=Duration.minutes(2),
            code=_lambda.Code.from_inline(_TRIGGER_CODE),
        )
        for fn in (on_event, is_complete):
            fn.add_to_role_policy(iam.PolicyStatement(
                actions=[
                    "codebuild:StartBuild",
                    "codebuild:BatchGetBuilds",
                ],
                resources=[project.project_arn],
            ))

        provider = cr.Provider(
            self, "InstallerProvider",
            on_event_handler=on_event,
            is_complete_handler=is_complete,
            query_interval=Duration.seconds(30),
            total_timeout=Duration.hours(1),
        )

        # Re-run the build whenever the source asset changes (redeploys of
        # the installer pick up new source), via the asset hash property.
        install = cdk.CustomResource(
            self, "RunInstaller",
            service_token=provider.service_token,
            properties={
                "SourceHash": source_asset.asset_hash,
                "SeedSampleData": seed_param.value_as_string,
                "ForgeConfig": config_param.value_as_string,
            },
        )
        install.node.add_dependency(project)

        CfnOutput(
            self, "InstallerProjectName",
            value=project.project_name,
            description="CodeBuild project that installs FORGE.",
        )
        CfnOutput(
            self, "InstallerLogGroup",
            value=log_group.log_group_name,
            description="Watch this log group for install progress.",
        )
        CfnOutput(
            self, "NextStep",
            value=(
                "When this stack reaches CREATE_COMPLETE, read the "
                "ForgeFrontend stack's DistributionUrl output for the "
                "live FORGE URL."
            ),
        )


# Inline handler for both onEvent (start build) and isComplete (poll).
# Kept inline so the installer is a single self-contained stack with no
# extra asset to package.
_TRIGGER_CODE = r'''
import os
import boto3

cb = boto3.client("codebuild")


def on_event(event, context):
    request_type = event.get("RequestType")
    if request_type == "Delete":
        # Nothing to do on delete — tearing down FORGE is a separate,
        # explicit action (cdk destroy / delete the Forge* stacks).
        return {"PhysicalResourceId": event.get("PhysicalResourceId", "forge-installer")}

    project = os.environ["PROJECT_NAME"]
    props = event.get("ResourceProperties", {})
    env_overrides = [
        {"name": "SEED_SAMPLE_DATA",
         "value": props.get("SeedSampleData", "no"),
         "type": "PLAINTEXT"},
        {"name": "FORGE_CONFIG",
         "value": props.get("ForgeConfig", "sandbox"),
         "type": "PLAINTEXT"},
    ]
    resp = cb.start_build(
        projectName=project,
        environmentVariablesOverride=env_overrides,
    )
    build_id = resp["build"]["id"]
    return {
        "PhysicalResourceId": build_id,
        "Data": {"BuildId": build_id},
    }


def is_complete(event, context):
    if event.get("RequestType") == "Delete":
        return {"IsComplete": True}

    build_id = event["PhysicalResourceId"]
    builds = cb.batch_get_builds(ids=[build_id]).get("builds", [])
    if not builds:
        return {"IsComplete": False}
    status = builds[0]["buildStatus"]
    if status == "IN_PROGRESS":
        return {"IsComplete": False}
    if status == "SUCCEEDED":
        return {"IsComplete": True, "Data": {"BuildStatus": status}}
    # FAILED / FAULT / STOPPED / TIMED_OUT -> fail the stack loudly.
    raise Exception(
        f"FORGE installer build {build_id} finished with status {status}. "
        f"Check the InstallerLogGroup for details."
    )
'''
