"""PCSR regression tests for shared-stack and installer hardening.

Assert over synthesized templates. Prerequisite:

    cd infra
    cdk synth --context config=sandbox
    cdk --app "python3 installer_app.py" synth ForgeInstaller

Run:

    cd infra && python3 -m unittest discover -s tests -v
"""
import json
import unittest

from template_helpers import (
    TemplateTestCase, as_list, iam_statements, resources_of_type,
)


class TestSharedBuckets(TemplateTestCase):
    stack = "ForgeShared"

    def test_every_bucket_denies_non_tls(self):
        buckets = resources_of_type(self.template, "AWS::S3::Bucket")
        policies = resources_of_type(self.template, "AWS::S3::BucketPolicy")
        self.assertTrue(buckets)
        for lid in buckets:
            covered = False
            for pol in policies.values():
                if json.dumps(pol["Properties"]["Bucket"]).find(lid) < 0:
                    continue
                for st in as_list(
                    pol["Properties"]["PolicyDocument"]["Statement"]
                ):
                    cond = st.get("Condition", {}).get("Bool", {})
                    if (
                        st.get("Effect") == "Deny"
                        and cond.get("aws:SecureTransport") == "false"
                    ):
                        covered = True
            self.assertTrue(covered, "%s lacks a TLS-only deny" % lid)

    def test_no_saml_identity_provider(self):
        self.assertFalse(resources_of_type(
            self.template, "AWS::Cognito::UserPoolIdentityProvider",
        ))


class TestInstallerRole(TemplateTestCase):
    stack = "ForgeInstaller"

    def test_trust_policy_has_source_conditions(self):
        roles = resources_of_type(self.template, "AWS::IAM::Role")
        trusts = [
            r["Properties"]["AssumeRolePolicyDocument"]["Statement"][0]
            for lid, r in roles.items() if "InstallerBuildRole" in lid
        ]
        self.assertEqual(len(trusts), 1)
        cond = trusts[0]["Condition"]
        self.assertIn("aws:SourceAccount", cond["StringEquals"])
        self.assertIn("aws:SourceArn", cond["ArnLike"])

    def test_assume_role_is_exact_bootstrap_roles(self):
        found = None
        for _lid, st in iam_statements(self.template):
            if st.get("Sid") == "AssumeCdkBootstrapRoles":
                found = st
        self.assertIsNotNone(found)
        text = json.dumps(found["Resource"])
        self.assertNotIn("role/cdk-*", text)
        self.assertNotIn("*", text)
        for kind in ("deploy", "file-publishing", "lookup",
                     "image-publishing"):
            self.assertIn("cdk-hnb659fds-%s-role-" % kind, text)


if __name__ == "__main__":
    unittest.main()
