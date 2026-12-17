"""PCSR N2 regression: the installer build role reads only what it needs.

The CodeBuild role that runs the in-account install used to read every SSM
parameter and describe every CloudFormation stack in the account and region
("*"). Now:

- ssm:GetParameter and ssm:GetParameters reach one parameter,
  /cdk-bootstrap/<qualifier>/version, the CDK bootstrap version check;
- CloudFormation describe and get actions, which are all authorized
  against a stack ARN, reach the Forge stacks and the CDK bootstrap stack
  (`cdk bootstrap` in the buildspec reads it to confirm it is current);
- "*" remains only for actions that have no resource-level permissions:
  cloudformation:ListStacks, cloudformation:ValidateTemplate,
  cloudformation:GetTemplateSummary, sts:GetCallerIdentity and
  ecr:GetAuthorizationToken.

The stack is synthesized for this suite by synth_support.py, once with the
default bootstrap qualifier and once with a custom one. No prior
`cdk synth` or AWS credentials are needed.

Run from infra/:

    python3 -m unittest discover -s tests -p test_installer_policy.py -v
"""
import os
import sys
import unittest

sys.path.insert(0, os.path.dirname(os.path.abspath(__file__)))

from synth_support import synth_installer  # noqa: E402
from template_helpers import (  # noqa: E402
    as_list,
    flatten_resource_arns,
    role_statements,
    statement_actions,
)

CUSTOM_QUALIFIER = "custom42"

UNSCOPED_ALLOWED = {
    "cloudformation:ListStacks",
    "cloudformation:ValidateTemplate",
    "cloudformation:GetTemplateSummary",
    "sts:GetCallerIdentity",
    "ecr:GetAuthorizationToken",
}
STACK_SCOPED_READS = {
    "cloudformation:DescribeStacks",
    "cloudformation:DescribeStackEvents",
    "cloudformation:DescribeStackResource",
    "cloudformation:DescribeStackResources",
    "cloudformation:GetTemplate",
    "cloudformation:ListStackResources",
    "cloudformation:DescribeChangeSet",
    "cloudformation:ListChangeSets",
}
ALLOWED_STACK_ARN_SUFFIXES = (":stack/Forge*/*", ":stack/CDKToolkit/*")

_TEMPLATES = {}


def setUpModule():
    _TEMPLATES["default"], _TEMPLATES["custom"] = synth_installer(
        {}, {"@aws-cdk/core:bootstrapQualifier": CUSTOM_QUALIFIER},
    )


def build_role_statements(template):
    by_role = role_statements(template)
    ids = [lid for lid in by_role if lid.startswith("InstallerBuildRole")]
    if len(ids) != 1:
        raise AssertionError("expected one build role, found %s" % ids)
    return by_role[ids[0]]


def ssm_resources(statements):
    actions, arns = set(), []
    for st in statements:
        ssm = {a for a in statement_actions(st) if a.startswith("ssm:")}
        if ssm:
            actions |= ssm
            arns.extend(flatten_resource_arns(st))
    return actions, arns


class InstallerBuildRole(unittest.TestCase):
    @classmethod
    def setUpClass(cls):
        cls.statements = build_role_statements(_TEMPLATES["default"])

    def test_ssm_reads_only_the_bootstrap_version_parameter(self):
        actions, arns = ssm_resources(self.statements)
        self.assertEqual(actions, {"ssm:GetParameter", "ssm:GetParameters"})
        self.assertEqual(len(arns), 1, arns)
        self.assertTrue(
            arns[0].endswith(":parameter/cdk-bootstrap/hnb659fds/version"),
            arns[0],
        )
        self.assertNotIn("*", arns[0])

    def test_wildcard_resource_only_for_actions_without_resource_scoping(self):
        unscoped = set()
        for st in self.statements:
            if "*" in as_list(st.get("Resource")):
                unscoped |= set(statement_actions(st))
        self.assertEqual(unscoped, UNSCOPED_ALLOWED)

    def test_stack_reads_are_limited_to_forge_and_bootstrap_stacks(self):
        granted = set()
        for st in self.statements:
            reads = set(statement_actions(st)) & STACK_SCOPED_READS
            if not reads:
                continue
            granted |= reads
            arns = flatten_resource_arns(st)
            self.assertTrue(arns, st)
            for arn in arns:
                self.assertTrue(
                    arn.endswith(ALLOWED_STACK_ARN_SUFFIXES),
                    "%s granted on %s" % (sorted(reads), arn),
                )
        # Positive: the post-build output reads and the `cdk bootstrap`
        # check still work.
        self.assertEqual(granted, STACK_SCOPED_READS)

    def test_seed_key_access_is_limited_by_alias(self):
        matches = [
            st for st in self.statements
            if "kms:GenerateDataKey*" in statement_actions(st)
        ]
        self.assertEqual(len(matches), 1, matches)
        statement = matches[0]
        self.assertEqual(
            set(statement_actions(statement)),
            {
                "kms:Decrypt", "kms:Encrypt", "kms:ReEncrypt*",
                "kms:GenerateDataKey*", "kms:DescribeKey",
            },
        )
        resources = flatten_resource_arns(statement)
        self.assertEqual(len(resources), 1, resources)
        self.assertTrue(resources[0].endswith(":key/*"), resources[0])
        self.assertNotEqual(resources[0], "*")
        self.assertEqual(
            statement.get("Condition"),
            {"ForAnyValue:StringEquals": {
                "kms:ResourceAliases": "alias/forge-data-key",
            }},
        )


class InstallerCustomQualifier(unittest.TestCase):
    def test_ssm_parameter_follows_the_bootstrap_qualifier(self):
        actions, arns = ssm_resources(
            build_role_statements(_TEMPLATES["custom"]),
        )
        self.assertEqual(actions, {"ssm:GetParameter", "ssm:GetParameters"})
        self.assertEqual(len(arns), 1, arns)
        self.assertTrue(
            arns[0].endswith(
                ":parameter/cdk-bootstrap/%s/version" % CUSTOM_QUALIFIER
            ),
            arns[0],
        )
        self.assertNotIn("hnb659fds", arns[0])


if __name__ == "__main__":
    unittest.main()
