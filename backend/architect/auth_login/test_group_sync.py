"""#44 regression: strict group sync must fail closed.

Stdlib unittest (no pytest dep). boto3 + env are stubbed so index.py
imports without the Lambda runtime.

  python3 -m unittest test_group_sync -v
"""
import sys
import types
import unittest
from unittest import mock


def _load_index():
    # Stub boto3 so `boto3.client(...)` at import doesn't reach AWS.
    fake_clients = {}

    class _Exc(Exception):
        pass

    def client(name, *a, **k):
        c = mock.MagicMock(name=name)
        # Exception classes accessed as cognito.exceptions.X
        c.exceptions.UserNotFoundException = type(
            "UserNotFoundException", (_Exc,), {}
        )
        c.exceptions.NotAuthorizedException = type(
            "NotAuthorizedException", (_Exc,), {}
        )
        fake_clients[name] = c
        return c

    boto3 = types.ModuleType("boto3")
    boto3.client = client
    sys.modules["boto3"] = boto3

    import os
    os.environ.setdefault("USER_POOL_ID", "pool")
    os.environ.setdefault("CLIENT_ID", "client")
    for m in ("index",):
        sys.modules.pop(m, None)
    import index
    return index, fake_clients


class StrictGroupSyncTest(unittest.TestCase):
    def setUp(self):
        self.index, self.clients = _load_index()
        self.cognito = self.clients["cognito-idp"]

    def test_strict_raises_when_list_fails(self):
        self.cognito.admin_list_groups_for_user.side_effect = RuntimeError("boom")
        with self.assertRaises(self.index.GroupSyncError):
            self.index._sync_cognito_groups(
                "u", {"forge-internal"}, {"forge-internal"}, strict=True
            )

    def test_strict_raises_when_remove_fails(self):
        # User currently in a managed group that AD no longer grants.
        self.cognito.admin_list_groups_for_user.return_value = {
            "Groups": [{"GroupName": "forge-pace-admin"}]
        }
        self.cognito.admin_remove_user_from_group.side_effect = RuntimeError("boom")
        with self.assertRaises(self.index.GroupSyncError):
            self.index._sync_cognito_groups(
                "u", set(), {"forge-pace-admin"}, strict=True
            )

    def test_nonstrict_swallows_list_failure(self):
        # cognito add-only flow must not raise on a list failure.
        self.cognito.admin_list_groups_for_user.side_effect = RuntimeError("boom")
        self.index._sync_cognito_groups(
            "u", {"forge-customer"}, {"forge-customer"}, strict=False
        )  # no exception

    def test_strict_success_removes_stale_group(self):
        self.cognito.admin_list_groups_for_user.return_value = {
            "Groups": [{"GroupName": "forge-pace-admin"}]
        }
        self.cognito.admin_remove_user_from_group.side_effect = None
        self.index._sync_cognito_groups(
            "u", set(), {"forge-pace-admin"}, strict=True
        )
        self.cognito.admin_remove_user_from_group.assert_called_once()


if __name__ == "__main__":
    unittest.main()
