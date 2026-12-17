"""PCSR N6 regression: data CMK grants follow each role's data access.

With data_protection.cmk on, SharedStack encrypts the table and the policy
and CFN template buckets with one customer-managed key. The old helper
walked every Lambda function in the API stacks and gave each role
kms:Decrypt, kms:Encrypt, kms:ReEncrypt* and kms:GenerateDataKey*,
including roles that read no data (health, config, remediation, Cognito
login). The grants now follow the role's data access:

- no table or bucket access: no KMS action;
- read-only table or bucket access: kms:Decrypt only;
- table or bucket writes, and the S3 presigner: the encrypt/decrypt set,
  which must include kms:Decrypt (DynamoDB and S3 reads) and
  kms:GenerateDataKey* (S3 PutObject).

The stacks are synthesized for this suite by synth_support.py from the
shipped sandbox-hardened.yaml (data_protection.enabled and .cmk true), with
features.knowledge_base turned on so the Bedrock KB service role is built
too. sandbox.yaml, which has no CMK, is the negative case. No prior
`cdk synth`, npm build or AWS credentials are needed.

Run from infra/:

    python3 -m unittest discover -s tests -p test_data_key_grants.py -v
"""
import os
import sys
import unittest

sys.path.insert(0, os.path.dirname(os.path.abspath(__file__)))

from synth_support import load_config, synth_app  # noqa: E402
from template_helpers import (  # noqa: E402
    as_list,
    resources_of_type,
    role_statements,
    statement_actions,
)

KMS_DECRYPT_ONLY = {"kms:Decrypt"}
# The part of the encrypt/decrypt grant a writer actually exercises.
KMS_WRITER_NEEDS = {"kms:Decrypt", "kms:Encrypt", "kms:GenerateDataKey*"}

# Data-plane actions on the shared table and buckets, by direction. An
# action in neither set fails the invariant test until it is classified.
DATA_READ_ACTIONS = {
    "dynamodb:BatchGetItem",
    "dynamodb:ConditionCheckItem",
    "dynamodb:GetItem",
    "dynamodb:Query",
    "dynamodb:Scan",
    "s3:GetObject",
    "s3:ListBucket",
}
DATA_WRITE_ACTIONS = {
    "dynamodb:BatchWriteItem",
    "dynamodb:DeleteItem",
    "dynamodb:PutItem",
    "dynamodb:UpdateItem",
    "s3:DeleteObject",
    "s3:PutObject",
}

# Every PACE function, by the key access it should get. Suffixes of the
# Forge-Pace-* physical names.
PACE_NO_DATA = ("Health", "Config", "RemediateEvaluation")
PACE_READ_ONLY = (
    "ListPolicies", "Frameworks", "GetEvalStatus", "GetEvalResults",
    "GetEvalReview", "GetAuditTrail", "ListEvaluations", "ListAudit",
    "EvalStats",
)
PACE_WRITERS = (
    "CreatePolicy", "PatchFinding", "SendBackEvaluation", "OverrideVerdict",
    "AddReviewNote", "StartEvaluation", "DeleteEvaluation",
    "ProcessEvaluation", "ProcessApproval", "ApproveEvaluation",
)
PACE_PRESIGNER = "PresignedUrl"

_TEMPLATES = {}


def setUpModule():
    hardened = load_config("sandbox-hardened")
    _TEMPLATES["hardened_data_protection"] = dict(
        hardened.get("data_protection") or {}
    )
    hardened["features"]["knowledge_base"] = True
    sandbox = load_config("sandbox")
    _TEMPLATES["sandbox_data_protection"] = sandbox.get("data_protection")
    _TEMPLATES["cmk"], _TEMPLATES["no_cmk"] = synth_app(hardened, sandbox)


def kms_actions(statements):
    return {
        a for st in statements for a in statement_actions(st)
        if a.startswith("kms:")
    }


def data_actions(statements):
    return {
        a for st in statements for a in statement_actions(st)
        if a.split(":", 1)[0] in ("dynamodb", "s3")
    }


def function_roles(template):
    """{FunctionName, or logical ID when unnamed: role logical ID}."""
    out = {}
    functions = resources_of_type(template, "AWS::Lambda::Function")
    for lid, fn in functions.items():
        role = fn["Properties"].get("Role")
        if isinstance(role, dict) and "Fn::GetAtt" in role:
            name = fn["Properties"].get("FunctionName")
            out[name if isinstance(name, str) else lid] = role["Fn::GetAtt"][0]
    return out


def function_kms(template):
    roles = role_statements(template)
    return {
        fn: kms_actions(roles[role])
        for fn, role in function_roles(template).items()
    }


class DataKeyGrantsWithCmk(unittest.TestCase):
    @classmethod
    def setUpClass(cls):
        cls.templates = _TEMPLATES["cmk"]
        cls.pace = function_kms(cls.templates["ForgePaceAPI"])
        cls.architect = function_kms(cls.templates["ForgeArchitectAPI"])

    def test_hardened_config_turns_on_the_cmk(self):
        """Precondition: the shipped hardened config is the CMK case."""
        self.assertEqual(
            _TEMPLATES["hardened_data_protection"],
            {"enabled": True, "cmk": True},
        )
        shared = self.templates["ForgeShared"]
        self.assertEqual(len(resources_of_type(shared, "AWS::KMS::Key")), 1)
        aliases = resources_of_type(shared, "AWS::KMS::Alias")
        self.assertEqual(len(aliases), 1)
        self.assertEqual(
            next(iter(aliases.values()))["Properties"]["AliasName"],
            "alias/forge-data-key",
        )

    def test_every_pace_function_is_classified(self):
        """A new PACE function must be added to one of the lists above."""
        expected = {
            "Forge-Pace-%s" % n
            for n in PACE_NO_DATA + PACE_READ_ONLY + PACE_WRITERS
            + (PACE_PRESIGNER,)
        }
        found = {n for n in self.pace if n.startswith("Forge-Pace-")}
        self.assertEqual(found, expected)

    def test_no_data_functions_get_no_kms(self):
        for name in PACE_NO_DATA:
            self.assertEqual(self.pace["Forge-Pace-%s" % name], set(), name)
        login = [fn for fn in self.architect if "AuthLoginFn" in fn]
        self.assertEqual(len(login), 1, sorted(self.architect))
        self.assertEqual(self.architect[login[0]], set())

    def test_read_only_functions_get_decrypt_only(self):
        for name in PACE_READ_ONLY:
            self.assertEqual(
                self.pace["Forge-Pace-%s" % name], KMS_DECRYPT_ONLY, name,
            )

    def test_kb_role_gets_decrypt_only_and_agent_role_none(self):
        roles = role_statements(self.templates["ForgeKnowledgeBase"])
        kb = [lid for lid in roles if lid.startswith("KBRole")]
        agent = [lid for lid in roles if lid.startswith("AgentRole")]
        self.assertEqual((len(kb), len(agent)), (1, 1), sorted(roles))
        self.assertEqual(kms_actions(roles[kb[0]]), KMS_DECRYPT_ONLY)
        self.assertEqual(kms_actions(roles[agent[0]]), set())

    def test_writers_and_presigner_get_encrypt_decrypt(self):
        for name in PACE_WRITERS + (PACE_PRESIGNER,):
            granted = self.pace["Forge-Pace-%s" % name]
            self.assertTrue(
                KMS_WRITER_NEEDS <= granted,
                "%s lacks %s" % (name, sorted(KMS_WRITER_NEEDS - granted)),
            )
        # ArchitectIQ read handlers have a dedicated decrypt-only role.
        readers = {fn: k for fn, k in self.architect.items()
                   if "GetArchitectureFn" in fn or "ListRequestsFn" in fn}
        self.assertEqual(len(readers), 2, sorted(self.architect))
        for fn, granted in readers.items():
            self.assertEqual(granted, KMS_DECRYPT_ONLY, fn)

        # Submit, generate-cfn and process-workload write the table or template
        # bucket and therefore need the writer grant. AuthLogin gets none.
        writers = {fn: k for fn, k in self.architect.items()
                   if "SubmitWorkloadFn" in fn
                   or "GenerateCfn" in fn
                   or "ProcessWorkload" in fn}
        self.assertEqual(len(writers), 3, sorted(self.architect))
        for fn, granted in writers.items():
            self.assertTrue(KMS_WRITER_NEEDS <= granted, fn)

    def test_key_actions_follow_data_access_for_every_role(self):
        """Invariant over every role in all five stacks, so a role added
        later is held to the same rule without editing this file."""
        checked = 0
        for stack, template in self.templates.items():
            for lid, statements in role_statements(template).items():
                where = "%s/%s" % (stack, lid)
                data = data_actions(statements)
                unknown = data - DATA_READ_ACTIONS - DATA_WRITE_ACTIONS
                self.assertFalse(
                    unknown,
                    "%s: classify %s as a read or a write"
                    % (where, sorted(unknown)),
                )
                granted = kms_actions(statements)
                if not data:
                    self.assertEqual(
                        granted, set(), "%s reads no data" % where,
                    )
                elif data <= DATA_READ_ACTIONS:
                    self.assertEqual(
                        granted, KMS_DECRYPT_ONLY, "%s only reads" % where,
                    )
                else:
                    self.assertTrue(
                        KMS_WRITER_NEEDS <= granted, "%s writes" % where,
                    )
                checked += 1
        self.assertGreater(checked, 15)

    def test_key_statements_name_only_the_data_key(self):
        """Every KMS statement targets the shared data key ARN, never "*"."""
        shared = self.templates["ForgeShared"]
        key_ids = set(resources_of_type(shared, "AWS::KMS::Key"))
        key_exports = {
            out["Export"]["Name"]
            for out in shared.get("Outputs", {}).values()
            if "Export" in out
            and isinstance(out.get("Value"), dict)
            and (out["Value"].get("Fn::GetAtt") or [None])[0] in key_ids
        }
        self.assertEqual(len(key_exports), 1)
        found = 0
        for stack, template in self.templates.items():
            for lid, statements in role_statements(template).items():
                for st in statements:
                    if not any(a.startswith("kms:")
                               for a in statement_actions(st)):
                        continue
                    found += 1
                    self.assertEqual(
                        as_list(st.get("Resource")),
                        [{"Fn::ImportValue": next(iter(key_exports))}],
                        "%s/%s" % (stack, lid),
                    )
        self.assertGreater(found, 0)


class NoKeyGrantsWithoutCmk(unittest.TestCase):
    """Negative case: the shipped sandbox config has no CMK, so no role
    gets any KMS action."""

    @classmethod
    def setUpClass(cls):
        cls.templates = _TEMPLATES["no_cmk"]

    def test_sandbox_config_has_no_cmk(self):
        self.assertIsNone(_TEMPLATES["sandbox_data_protection"])
        self.assertEqual(
            resources_of_type(self.templates["ForgeShared"], "AWS::KMS::Key"),
            {},
        )

    def test_no_role_has_kms_actions(self):
        for stack, template in self.templates.items():
            for lid, statements in role_statements(template).items():
                self.assertEqual(
                    kms_actions(statements), set(), "%s/%s" % (stack, lid),
                )


if __name__ == "__main__":
    unittest.main()
