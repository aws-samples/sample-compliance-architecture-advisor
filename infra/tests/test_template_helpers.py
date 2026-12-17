"""Self-test for template_helpers.

Proves the harness can distinguish a compliant template from a
non-compliant one — i.e. that assertions written with it are capable of
going red. A helper that can only report success is worth nothing as a
verification tool.

  cd infra && python3 -m unittest discover -s tests -v
"""
import unittest

from template_helpers import (
    TemplateTestCase,
    as_list,
    flatten_resource_arns,
    iam_statements,
    resources_of_type,
    role_statements,
    statement_actions,
)

# A minimal template with one deliberately over-broad statement and one
# correctly scoped statement.
FIXTURE = {
    "Resources": {
        "BroadPolicy": {
            "Type": "AWS::IAM::Policy",
            "Properties": {
                "PolicyDocument": {
                    "Statement": [
                        {
                            "Action": "s3:*",
                            "Effect": "Allow",
                            "Resource": "*",
                        }
                    ]
                }
            },
        },
        "ScopedRole": {
            "Type": "AWS::IAM::Role",
            "Properties": {
                "Policies": [
                    {
                        "PolicyDocument": {
                            "Statement": [
                                {
                                    "Action": ["bedrock:InvokeModel"],
                                    "Effect": "Allow",
                                    "Resource": {
                                        "Fn::Sub": "arn:${AWS::Partition}:bedrock:*::foundation-model/*"
                                    },
                                }
                            ]
                        }
                    }
                ]
            },
        },
        "ATable": {"Type": "AWS::DynamoDB::Table", "Properties": {}},
    }
}


class TestHelpers(unittest.TestCase):
    def test_iam_statements_finds_both_shapes(self):
        """Statements hide in AWS::IAM::Policy *and* inline on roles."""
        found = list(iam_statements(FIXTURE))
        ids = sorted(lid for lid, _ in found)
        self.assertEqual(ids, ["BroadPolicy", "ScopedRole"])

    def test_detects_wildcard_resource(self):
        """The harness can see an over-broad grant. This is the capability
        every infra witness depends on."""
        offenders = [
            lid
            for lid, st in iam_statements(FIXTURE)
            if "*" in flatten_resource_arns(st)
        ]
        self.assertEqual(offenders, ["BroadPolicy"])

    def test_scoped_arn_is_not_flagged_as_wildcard(self):
        """An ARN merely *containing* a wildcard is not Resource: "*".
        Guards against a witness that would fire on correct policies."""
        arns = [
            arn
            for lid, st in iam_statements(FIXTURE)
            if lid == "ScopedRole"
            for arn in flatten_resource_arns(st)
        ]
        self.assertEqual(len(arns), 1)
        self.assertIn("foundation-model", arns[0])
        self.assertNotEqual(arns[0], "*")

    def test_resources_of_type(self):
        self.assertEqual(list(resources_of_type(FIXTURE, "AWS::DynamoDB::Table")), ["ATable"])
        self.assertEqual(resources_of_type(FIXTURE, "AWS::SQS::Queue"), {})

    def test_as_list_normalizes_scalars(self):
        self.assertEqual(as_list("a"), ["a"])
        self.assertEqual(as_list(["a", "b"]), ["a", "b"])
        self.assertEqual(as_list(None), [])

    def test_role_statements_joins_inline_and_attached_policies(self):
        """A grant() lands in an attached AWS::IAM::Policy, not inline, so
        a per-role check must see both. The policy attached to another role
        must not leak in."""
        template = {
            "Resources": {
                "ReaderRole": {
                    "Type": "AWS::IAM::Role",
                    "Properties": {"Policies": [{"PolicyDocument": {
                        "Statement": [{"Action": "dynamodb:GetItem"}],
                    }}]},
                },
                "OtherRole": {"Type": "AWS::IAM::Role", "Properties": {}},
                "ReaderDefaultPolicy": {
                    "Type": "AWS::IAM::Policy",
                    "Properties": {
                        "PolicyDocument": {
                            "Statement": [{"Action": ["kms:Decrypt"]}],
                        },
                        "Roles": [{"Ref": "ReaderRole"}],
                    },
                },
                "OtherDefaultPolicy": {
                    "Type": "AWS::IAM::Policy",
                    "Properties": {
                        "PolicyDocument": {
                            "Statement": {"Action": "s3:PutObject"},
                        },
                        "Roles": [{"Ref": "OtherRole"}],
                    },
                },
            }
        }
        by_role = role_statements(template)
        self.assertEqual(sorted(by_role), ["OtherRole", "ReaderRole"])
        reader = sorted(a for st in by_role["ReaderRole"]
                        for a in statement_actions(st))
        self.assertEqual(reader, ["dynamodb:GetItem", "kms:Decrypt"])
        other = [a for st in by_role["OtherRole"]
                 for a in statement_actions(st)]
        self.assertEqual(other, ["s3:PutObject"])


class TestRealTemplateLoads(TemplateTestCase):
    """Smoke test against a real synthed stack.

    Skips (does not fail) when cdk.out is absent, so a fresh clone is
    not reported as broken.
    """

    stack = "ForgePaceAPI"

    def test_template_has_resources(self):
        self.assertIn("Resources", self.template)
        self.assertGreater(len(self.template["Resources"]), 0)

    def test_lambda_functions_present(self):
        fns = resources_of_type(self.template, "AWS::Lambda::Function")
        self.assertGreater(len(fns), 0, "ForgePaceAPI should define Lambdas")


if __name__ == "__main__":
    unittest.main()
