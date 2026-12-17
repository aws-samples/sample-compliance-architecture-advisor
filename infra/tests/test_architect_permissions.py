"""ArchitectIQ role regression tests for grounded and ungrounded modes."""
import os
import sys
import unittest

sys.path.insert(0, os.path.dirname(os.path.abspath(__file__)))

from synth_support import load_config, synth_app  # noqa: E402
from template_helpers import (  # noqa: E402
    resources_of_type,
    role_statements,
    statement_actions,
)


def actions(statements):
    return {a for st in statements for a in statement_actions(st)}


def function_roles(template):
    out = {}
    for lid, fn in resources_of_type(template, "AWS::Lambda::Function").items():
        role = fn["Properties"].get("Role")
        if isinstance(role, dict) and "Fn::GetAtt" in role:
            name = fn["Properties"].get("FunctionName")
            out[name if isinstance(name, str) else lid] = role["Fn::GetAtt"][0]
    return out


class ArchitectPermissions(unittest.TestCase):
    @classmethod
    def setUpClass(cls):
        config = load_config("sandbox")
        cls.template = synth_app(config)[0]["ForgeArchitectAPI"]
        cls.roles = role_statements(cls.template)
        cls.functions = function_roles(cls.template)

    def role_actions(self, fragment):
        matches = [role for fn, role in self.functions.items() if fragment in fn]
        self.assertEqual(len(matches), 1, (fragment, sorted(self.functions)))
        return actions(self.roles[matches[0]])

    def test_get_and_list_roles_are_read_only(self):
        for fragment in ("GetArchitectureFn", "ListRequestsFn"):
            granted = self.role_actions(fragment)
            self.assertIn("dynamodb:GetItem", granted)
            self.assertIn("dynamodb:Query", granted)
            self.assertNotIn("dynamodb:PutItem", granted)
            self.assertNotIn("dynamodb:UpdateItem", granted)
            self.assertFalse(any(a.startswith("s3:") for a in granted))

    def test_default_sandbox_process_role_can_use_direct_model(self):
        granted = self.role_actions("Forge-Architect-ProcessWorkload")
        self.assertIn("bedrock:InvokeModel", granted)
        self.assertIn("bedrock:InvokeAgent", granted)
        self.assertIn("dynamodb:GetItem", granted)
        self.assertIn("dynamodb:UpdateItem", granted)
        self.assertIn("s3:GetObject", granted)


if __name__ == "__main__":
    unittest.main()
