"""F4: generate_cfn must apply the owner-or-admin check (as get_architecture
does) before returning or generating anything.

  python3 -m unittest test_owner_check -v
"""
import importlib.util
import json
import os
import sys
import types
import unittest
from unittest import mock


def _load(table, bedrock, lam):
    clients = {"bedrock-runtime": bedrock, "s3": mock.MagicMock(), "lambda": lam}
    fake = types.SimpleNamespace(
        resource=lambda *a, **k: types.SimpleNamespace(Table=lambda *a2, **k2: table),
        client=lambda svc, **k: clients.get(svc, mock.MagicMock()),
    )
    with mock.patch.dict(os.environ, {"REQUESTS_TABLE": "t", "CFN_BUCKET": "b"}), \
         mock.patch.dict(sys.modules, {"boto3": fake}):
        spec = importlib.util.spec_from_file_location("owner_gen", "index.py")
        mod = importlib.util.module_from_spec(spec)
        spec.loader.exec_module(mod)
    return mod


def _event(user, groups=None, request_id="r1"):
    claims = {"cognito:username": user}
    if groups is not None:
        claims["cognito:groups"] = groups
    return {
        "requestContext": {"http": {"method": "POST"},
                           "authorizer": {"jwt": {"claims": claims}}},
        "body": json.dumps({"requestId": request_id}),
    }


class OwnerCheckTest(unittest.TestCase):
    def setUp(self):
        self.table = mock.MagicMock()
        self.bedrock = mock.MagicMock()
        self.lam = mock.MagicMock()
        self.mod = _load(self.table, self.bedrock, self.lam)
        self.ctx = types.SimpleNamespace(function_name="fn")

    def _item(self, **extra):
        item = {"requestedBy": "alice", "status": "COMPLETED"}
        item.update(extra)
        self.table.get_item.return_value = {"Item": item}

    def test_owner_allowed(self):
        self._item()
        resp = self.mod.handler(_event("alice"), self.ctx)
        self.assertEqual(resp["statusCode"], 202)
        self.assertEqual(self.lam.invoke.call_count, 1)

    def test_owner_reads_completed_template(self):
        self._item(cfnStatus="COMPLETED", cfnPreview="p", cfnUrl="u", consoleUrl="c")
        resp = self.mod.handler(_event("alice"), self.ctx)
        self.assertEqual(resp["statusCode"], 200)

    def test_other_user_gets_404_and_no_side_effects(self):
        self._item(cfnStatus="COMPLETED", cfnPreview="secret", cfnUrl="u")
        resp = self.mod.handler(_event("mallory"), self.ctx)
        self.assertEqual(resp["statusCode"], 404)
        self.assertNotIn("secret", resp["body"])
        self.table.update_item.assert_not_called()
        self.lam.invoke.assert_not_called()
        self.bedrock.invoke_model.assert_not_called()

    def test_other_user_cannot_trigger_generation(self):
        self._item()
        resp = self.mod.handler(_event("mallory", groups=["some-group"]), self.ctx)
        self.assertEqual(resp["statusCode"], 404)
        self.table.update_item.assert_not_called()
        self.lam.invoke.assert_not_called()

    def test_admin_allowed(self):
        self._item()
        resp = self.mod.handler(_event("root", groups=["forge-internal"]), self.ctx)
        self.assertEqual(resp["statusCode"], 202)

    def test_pace_admin_is_not_admin(self):
        self._item()
        resp = self.mod.handler(_event("runner", groups=["forge-pace-admin"]), self.ctx)
        self.assertEqual(resp["statusCode"], 404)

    def test_row_without_owner_denied(self):
        self.table.get_item.return_value = {"Item": {"status": "COMPLETED"}}
        resp = self.mod.handler(_event("alice"), self.ctx)
        self.assertEqual(resp["statusCode"], 404)


if __name__ == "__main__":
    unittest.main()
