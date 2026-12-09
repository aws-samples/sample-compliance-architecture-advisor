#!/usr/bin/env python3
"""
CDK app entry for the FORGE in-account installer.

Kept separate from app.py: app.py synths the five FORGE application
stacks, which is what the installer's CodeBuild build deploys. This app
synths ONLY the ForgeInstaller stack — the single thing a self-serve
customer launches.

Deploy:
    cd infra
    cdk --app "python3 installer_app.py" deploy ForgeInstaller \
        --parameters SeedSampleData=no

or via the convenience wrapper: scripts/install-sandbox.sh
"""
import os
import aws_cdk as cdk

from stacks.installer import InstallerStack

app = cdk.App()

InstallerStack(
    app, "ForgeInstaller",
    env=cdk.Environment(
        account=os.environ.get("CDK_DEFAULT_ACCOUNT"),
        region=os.environ.get("CDK_DEFAULT_REGION", "us-east-1"),
    ),
    description=(
        "FORGE self-serve installer: runs an in-account CodeBuild that "
        "deploys the full FORGE application. No public S3."
    ),
)

app.synth()
