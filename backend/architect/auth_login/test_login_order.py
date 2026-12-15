"""F27: groups are seeded only after the password is verified.

  python3 -m unittest test_login_order -v
"""
import base64
import json
import os
import sys
import types
import unittest
from unittest import mock


def _jwt(groups):
    payload = base64.urlsafe_b64encode(
        json.dumps({"cognito:groups": groups}).encode()
    ).decode().rstrip("=")
    return f"h.{payload}.s"


def _load_index():
    class _Exc(Exception):
        pass

    c = mock.MagicMock(name="cognito-idp")
    c.exceptions.UserNotFoundException = type("UserNotFoundException", (_Exc,), {})
    c.exceptions.NotAuthorizedException = type("NotAuthorizedException", (_Exc,), {})
    boto3 = types.ModuleType("boto3")
    boto3.client = lambda *a, **k: c
    env = {"USER_POOL_ID": "pool", "CLIENT_ID": "client",
           "EMAIL_GROUP_MAP": "alice:forge-internal"}
    with mock.patch.dict(os.environ, env), \
         mock.patch.dict(sys.modules, {"boto3": boto3}):
        sys.modules.pop("index", None)
        import index
    return index, c


def _event(user="alice", pw="pw"):
    return {"requestContext": {"http": {"method": "POST"}},
            "body": json.dumps({"username": user, "password": pw})}


class LoginOrderTest(unittest.TestCase):
    def setUp(self):
        self.index, self.cognito = _load_index()

    def test_failed_password_does_not_change_groups(self):
        self.cognito.admin_initiate_auth.side_effect = (
            self.cognito.exceptions.NotAuthorizedException("bad")
        )
        resp = self.index.handler(_event(), None)
        self.assertEqual(resp["statusCode"], 401)
        self.cognito.admin_add_user_to_group.assert_not_called()
        self.cognito.admin_list_groups_for_user.assert_not_called()

    def test_unknown_user_does_not_change_groups(self):
        self.cognito.admin_initiate_auth.side_effect = (
            self.cognito.exceptions.UserNotFoundException("none")
        )
        resp = self.index.handler(_event(), None)
        self.assertEqual(resp["statusCode"], 401)
        self.cognito.admin_add_user_to_group.assert_not_called()

    def test_success_seeds_groups_then_reissues_tokens(self):
        self.cognito.admin_initiate_auth.side_effect = [
            {"AuthenticationResult": {"IdToken": _jwt([])}},
            {"AuthenticationResult": {"IdToken": _jwt(["forge-internal"])}},
        ]
        self.cognito.admin_list_groups_for_user.return_value = {"Groups": []}
        resp = self.index.handler(_event(), None)
        self.assertEqual(resp["statusCode"], 200)
        self.cognito.admin_add_user_to_group.assert_called_once_with(
            UserPoolId="pool", Username="alice", GroupName="forge-internal")
        self.assertEqual(self.cognito.admin_initiate_auth.call_count, 2)
        self.assertEqual(json.loads(resp["body"])["groups"], ["forge-internal"])

    def test_already_in_group_does_not_reissue(self):
        self.cognito.admin_initiate_auth.return_value = {
            "AuthenticationResult": {"IdToken": _jwt(["forge-internal"])}}
        self.cognito.admin_list_groups_for_user.return_value = {
            "Groups": [{"GroupName": "forge-internal"}]}
        resp = self.index.handler(_event(), None)
        self.assertEqual(resp["statusCode"], 200)
        self.cognito.admin_add_user_to_group.assert_not_called()
        self.assertEqual(self.cognito.admin_initiate_auth.call_count, 1)


if __name__ == "__main__":
    unittest.main()
