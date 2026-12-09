"""#137 idempotency tests for submit_workload (S2) + process_workload guard.

Run:  cd backend/architect/submit_workload && python3 -m unittest test_idempotency -v
Stdlib unittest only (repo convention). All AWS calls mocked.
"""
import contextlib
import importlib
import json
import sys
import types
import unittest
from unittest import mock


def _load_module(name, path, table, lambda_client=None, extra_env=None):
    """Import a Lambda module with boto3 stubbed out."""
    import os
    env = {
        "REQUESTS_TABLE": "test-table",
        "PROCESS_FN_NAME": "test-process-fn",
        "CFN_BUCKET": "test-bucket",
    }
    env.update(extra_env or {})
    fake_boto3 = types.SimpleNamespace(
        resource=lambda *_a, **_k: types.SimpleNamespace(Table=lambda *_a2, **_k2: table),
        client=lambda svc, **_k: lambda_client if svc == "lambda" else mock.MagicMock(),
    )
    with mock.patch.dict(os.environ, env), \
         mock.patch.dict(sys.modules, {"boto3": fake_boto3}):
        spec = importlib.util.spec_from_file_location(name, path)
        module = importlib.util.module_from_spec(spec)
        spec.loader.exec_module(module)
    return module


def _cond_fail():
    err = Exception("conditional check failed")
    err.response = {"Error": {"Code": "ConditionalCheckFailedException"}}
    return err


def _event(body=None, headers=None, user="user-a", method="POST"):
    e = {
        "requestContext": {
            "http": {"method": method},
            "authorizer": {"jwt": {"claims": {"cognito:username": user}}},
        },
        "headers": headers or {},
        "body": json.dumps(body if body is not None else {"workloadDescription": "a workload"}),
    }
    return e


class S2Base(unittest.TestCase):
    def setUp(self):
        self.table = mock.MagicMock()
        self.lambda_client = mock.MagicMock()
        self.mod = _load_module(
            "s2_index", "index.py", self.table, self.lambda_client,
        )
        self.idem = self.mod.idempotency


class TestClaimAndDispatch(S2Base):
    def test_fresh_request_claims_dispatches_confirms(self):
        """Happy path: claim -> put_item(REQ row) -> invoke -> CONFIRM."""
        resp = self.mod.handler(_event(), None)
        self.assertEqual(resp["statusCode"], 202)
        # claim put + entity put
        put_pks = [c.kwargs["Item"]["PK"] for c in self.table.put_item.call_args_list]
        self.assertTrue(any(pk.startswith("IDEMP#submit-workload#h#user-a#") for pk in put_pks))
        self.assertTrue(any(pk.startswith("REQ#") for pk in put_pks))
        self.assertEqual(self.lambda_client.invoke.call_count, 1)
        # CONFIRM after dispatch
        confirms = [c for c in self.table.update_item.call_args_list
                    if ":confirmed" in str(c)]
        self.assertEqual(len(confirms), 1)

    def test_claim_condition_has_all_three_legs(self):
        """AC-mutation target: D7's expression must carry all three OR legs."""
        self.mod.handler(_event(), None)
        claim_call = [c for c in self.table.put_item.call_args_list
                      if c.kwargs["Item"]["PK"].startswith("IDEMP#")][0]
        cond = claim_call.kwargs["ConditionExpression"]
        self.assertIn("attribute_not_exists(PK)", cond)
        self.assertIn("expiresAt < :now", cond)
        self.assertIn("createdAt < :stale", cond)

    def test_duplicate_replays_stored_body_no_second_dispatch(self):
        """AC5: the load-bearing assertion - replay means ZERO new work."""
        stored = {"responseBody": json.dumps({"requestId": "orig-id", "status": "PROCESSING"}),
                  "statusCode": 202, "resultId": "orig-id",
                  "payloadFingerprint": None}
        # compute the real fingerprint so it matches
        idem = self.mod.idempotency
        canonical = idem.canonical_payload("a workload", "", "")
        stored["payloadFingerprint"] = idem.fingerprint(canonical)
        self.table.put_item.side_effect = [_cond_fail()]
        self.table.get_item.return_value = {"Item": stored}
        with self.assertLogs(level="INFO") as cap:
            resp = self.mod.handler(_event(), None)
        self.assertEqual(resp["statusCode"], 202)
        self.assertEqual(json.loads(resp["body"])["requestId"], "orig-id")
        self.assertEqual(resp["headers"].get("X-Idempotent-Replay"), "true")
        self.assertEqual(self.lambda_client.invoke.call_count, 0)  # THE assertion
        events = [r for r in cap.records if "duplicate_suppressed" in r.getMessage()]
        self.assertEqual(len(events), 1)  # AC8 at the S2 dispatcher

    def test_explicit_key_wins_and_is_namespaced_k(self):
        resp = self.mod.handler(_event(headers={"idempotency-key": "client-key-1"}), None)
        self.assertEqual(resp["statusCode"], 202)
        claim_pk = [c.kwargs["Item"]["PK"] for c in self.table.put_item.call_args_list
                    if c.kwargs["Item"]["PK"].startswith("IDEMP#")][0]
        self.assertIn("#k#user-a#client-key-1", claim_pk)

    def test_invalid_explicit_key_400_never_echoes(self):
        resp = self.mod.handler(_event(headers={"Idempotency-Key": "bad key with spaces!"}), None)
        self.assertEqual(resp["statusCode"], 400)
        self.assertNotIn("bad key with spaces", resp["body"])

    def test_fingerprint_mismatch_422_never_replays(self):
        """AC10/L9: explicit-key reuse with a different payload."""
        stored = {"responseBody": "{}", "statusCode": 202, "resultId": "x",
                  "payloadFingerprint": "not-the-same"}
        self.table.put_item.side_effect = [_cond_fail()]
        self.table.get_item.return_value = {"Item": stored}
        resp = self.mod.handler(_event(headers={"idempotency-key": "k1"}), None)
        self.assertEqual(resp["statusCode"], 422)
        self.assertEqual(self.lambda_client.invoke.call_count, 0)

    def test_claim_infra_error_fails_open(self):
        """D16: dedupe is never an availability gate."""
        boom = Exception("throttled")
        boom.response = {"Error": {"Code": "ProvisionedThroughputExceededException"}}
        self.table.put_item.side_effect = [boom, mock.DEFAULT]
        resp = self.mod.handler(_event(), None)
        self.assertEqual(resp["statusCode"], 202)
        self.assertEqual(self.lambda_client.invoke.call_count, 1)

    def test_identity_absent_skips_dedupe(self):
        """D3b: no identity -> no claim rows, old behavior."""
        e = _event()
        e["requestContext"]["authorizer"] = {}
        resp = self.mod.handler(e, None)
        self.assertEqual(resp["statusCode"], 202)
        idemp_puts = [c for c in self.table.put_item.call_args_list
                      if c.kwargs["Item"]["PK"].startswith("IDEMP#")]
        self.assertEqual(len(idemp_puts), 0)
        self.assertEqual(self.lambda_client.invoke.call_count, 1)

    def test_v1_authorizer_shape_supported(self):
        """D3b dual-shape: private partition (REST v1) claims location."""
        e = _event()
        e["requestContext"]["authorizer"] = {"claims": {"cognito:username": "user-b"}}
        self.mod.handler(e, None)
        claim_pks = [c.kwargs["Item"]["PK"] for c in self.table.put_item.call_args_list
                     if c.kwargs["Item"]["PK"].startswith("IDEMP#")]
        self.assertEqual(len(claim_pks), 1)
        self.assertIn("#user-b#", claim_pks[0])

    def test_malformed_json_body_returns_400(self):
        """D16: deliberate 5xx->400 change."""
        e = _event()
        e["body"] = "{not json"
        resp = self.mod.handler(e, None)
        self.assertEqual(resp["statusCode"], 400)
        self.assertIn("valid JSON", resp["body"])


class TestReleaseBoundary(S2Base):
    @contextlib.contextmanager
    def _predispatch_boom(self):
        """Arm a ONE-SHOT throw inside the L5 pre-dispatch zone.

        The throw must land AFTER try_claim has succeeded and BEFORE
        table.put_item(REQ row). Patching time.time on its own cannot do that:
        index.py and idempotency.py bind the SAME `time` module object, and
        try_claim's first statement (`now = int(time.time())`) sits outside both
        its own try and index.py's pre-dispatch try - so a plain patch fires in
        the CLAIM zone and the release path is never reached at all.

        So the clock is armed only once the claim is on the table, and fires
        exactly once: logging's LogRecord also calls time.time(), and
        release()'s own warn-on-failure path must not be hijacked by the
        injection (that would fake the "never masks" proof in leg-v).
        """
        real_try_claim = self.idem.try_claim
        state = {"armed": False}

        def claiming(*args, **kwargs):
            outcome = real_try_claim(*args, **kwargs)
            state["armed"] = outcome == "claimed"
            return outcome

        def clock():
            if state["armed"]:
                state["armed"] = False  # one-shot
                raise RuntimeError("pre-dispatch boom")
            return 1000.0

        with mock.patch.object(self.idem, "try_claim", claiming), \
                mock.patch.object(self.mod.time, "time", clock):
            yield

    def test_predispatch_throw_releases_and_reraises(self):
        """AC11(iii): a throw BEFORE the first state-changing call releases
        the claim (expiresAt=0) and re-raises the original exception."""
        with self._predispatch_boom():
            with self.assertRaises(RuntimeError) as ctx:
                self.mod.handler(_event(), None)
        self.assertEqual(str(ctx.exception), "pre-dispatch boom")
        # Pins the ZONE: the claim row was written, but no state-changing call
        # was ever attempted (no REQ row, no invoke).
        put_pks = [c.kwargs["Item"]["PK"] for c in self.table.put_item.call_args_list]
        self.assertEqual(len(put_pks), 1)
        self.assertTrue(put_pks[0].startswith("IDEMP#submit-workload#h#user-a#"))
        self.assertEqual(self.lambda_client.invoke.call_count, 0)
        # ...and the claim was released exactly once, never confirmed.
        releases = [c for c in self.table.update_item.call_args_list
                    if ":zero" in str(c)]
        self.assertEqual(len(releases), 1)
        self.assertEqual(
            releases[0].kwargs["ExpressionAttributeValues"][":zero"], 0)
        confirms = [c for c in self.table.update_item.call_args_list
                    if ":confirmed" in str(c)]
        self.assertEqual(len(confirms), 0)

    def test_release_write_failure_never_masks(self):
        """AC11(v): the release write failing must not mask the original
        exception - it warns, and the ORIGINAL RuntimeError propagates."""
        # Distinct type from the injected throw, so "no masking" is provable.
        self.table.update_item.side_effect = ValueError("release write down")
        with self.assertLogs(level="WARNING") as cap:
            with self._predispatch_boom():
                with self.assertRaises(RuntimeError) as ctx:
                    self.mod.handler(_event(), None)
        # The original exception - not the release-write ValueError.
        self.assertEqual(str(ctx.exception), "pre-dispatch boom")
        self.assertNotIsInstance(ctx.exception, ValueError)
        # Release was attempted, and its failure was only warned about.
        releases = [c for c in self.table.update_item.call_args_list
                    if ":zero" in str(c)]
        self.assertEqual(len(releases), 1)
        warns = [r for r in cap.records if "release failed" in r.getMessage()]
        self.assertEqual(len(warns), 1)

    def test_invoke_throw_does_not_release(self):
        """AC11(i): an ISSUED call throwing leaves the claim PENDING."""
        self.lambda_client.invoke.side_effect = RuntimeError("boom")
        with self.assertRaises(RuntimeError):
            self.mod.handler(_event(), None)
        releases = [c for c in self.table.update_item.call_args_list
                    if ":zero" in str(c)]
        self.assertEqual(len(releases), 0)
        confirms = [c for c in self.table.update_item.call_args_list
                    if ":confirmed" in str(c)]
        self.assertEqual(len(confirms), 0)

    def test_entity_put_throw_does_not_release(self):
        """AC11 issued-zone: entity put_item throw -> PENDING, re-raised."""
        # first put = claim (succeeds), second put = REQ row (throws)
        self.table.put_item.side_effect = [mock.DEFAULT, RuntimeError("ddb down")]
        with self.assertRaises(RuntimeError):
            self.mod.handler(_event(), None)
        releases = [c for c in self.table.update_item.call_args_list
                    if ":zero" in str(c)]
        self.assertEqual(len(releases), 0)


class TestWindows(unittest.TestCase):
    """AC6 at the helper seam."""

    def setUp(self):
        self.table = mock.MagicMock()
        spec = importlib.util.spec_from_file_location("s2_idem", "idempotency.py")
        self.idem = importlib.util.module_from_spec(spec)
        spec.loader.exec_module(self.idem)

    def test_claim_values_encode_window_and_stale(self):
        self.idem.try_claim(self.table, "PK1", "rid", 202, "{}", "fp",
                            self.idem.DERIVED_WINDOW_SECONDS, now=1000)
        kwargs = self.table.put_item.call_args.kwargs
        self.assertEqual(kwargs["Item"]["expiresAt"], 1000 + 900)
        self.assertEqual(kwargs["ExpressionAttributeValues"][":stale"], 1000 - 90)

    def test_explicit_window_is_86400(self):
        self.idem.try_claim(self.table, "PK1", "rid", 202, "{}", "fp",
                            self.idem.EXPLICIT_WINDOW_SECONDS, now=1000)
        self.assertEqual(self.table.put_item.call_args.kwargs["Item"]["expiresAt"], 1000 + 86400)

    def test_release_sets_expiresat_zero_via_update(self):
        """L5: release is UpdateItem (never delete - architect lacks DeleteItem)."""
        self.idem.release(self.table, "PK1")
        self.table.update_item.assert_called_once()
        self.assertEqual(
            self.table.update_item.call_args.kwargs["ExpressionAttributeValues"][":zero"], 0)
        self.table.delete_item.assert_not_called()

    def test_derived_key_stable_and_hex(self):
        c = self.idem.canonical_payload("d", "c", "w")
        k1 = self.idem.derive_key("u", c)
        k2 = self.idem.derive_key("u", c)
        self.assertEqual(k1, k2)
        self.assertRegex(k1, r"^[0-9a-f]{64}$")

    def test_suppression_event_shape(self):
        with self.assertLogs(level="INFO") as cap:
            self.idem.emit_suppression("some-key", "abc<script>")
        evt = json.loads(cap.records[0].message)
        self.assertEqual(evt["event"], "idempotency.duplicate_suppressed")
        self.assertEqual(len(evt["keyFingerprint"]), 12)
        self.assertNotIn("<", evt["replayedId"])  # sanitized


class TestProcessWorkloadGuard(unittest.TestCase):
    """AC9 for the S2 worker (L8a). Registry literals: architect UPPERCASE."""

    def _load(self, table):
        bedrock_agent = mock.MagicMock()
        fake_boto3 = types.SimpleNamespace(
            resource=lambda *_a, **_k: types.SimpleNamespace(Table=lambda *_a2, **_k2: table),
            client=lambda svc, **_k: bedrock_agent,
        )
        import os
        env = {"REQUESTS_TABLE": "t", "AGENT_ID": "a", "AGENT_ALIAS_ID": "al"}
        with mock.patch.dict(os.environ, env), \
             mock.patch.dict(sys.modules, {"boto3": fake_boto3}):
            spec = importlib.util.spec_from_file_location(
                "s2_worker", "../process_workload/index.py")
            module = importlib.util.module_from_spec(spec)
            spec.loader.exec_module(module)
        return module, bedrock_agent

    def test_terminal_row_suppresses_rerun(self):
        table = mock.MagicMock()
        table.get_item.return_value = {"Item": {"status": "COMPLETED"}}
        mod, bedrock_agent = self._load(table)
        with self.assertLogs(level="INFO") as cap:
            mod.handler({"requestId": "r1", "workloadDescription": "d"}, None)
        bedrock_agent.invoke_agent.assert_not_called()
        table.update_item.assert_not_called()
        events = [r for r in cap.records if "duplicate_suppressed" in r.getMessage()]
        self.assertEqual(len(events), 1)  # AC8 at the S2 worker

    def test_nonterminal_row_proceeds(self):
        table = mock.MagicMock()
        table.get_item.return_value = {"Item": {"status": "PROCESSING"}}
        mod, bedrock_agent = self._load(table)
        # let the real body run; it will fail downstream on mocks, but it MUST
        # get past the guard - assert the agent was attempted.
        try:
            mod.handler({"requestId": "r1", "workloadDescription": "d"}, None)
        except Exception:
            pass
        self.assertTrue(bedrock_agent.invoke_agent.called)

    def test_guard_uses_uppercase_literals(self):
        """Enum-casing mutation target: lowercase 'completed' must NOT suppress."""
        table = mock.MagicMock()
        table.get_item.return_value = {"Item": {"status": "completed"}}  # wrong case
        mod, bedrock_agent = self._load(table)
        try:
            mod.handler({"requestId": "r1", "workloadDescription": "d"}, None)
        except Exception:
            pass
        self.assertTrue(bedrock_agent.invoke_agent.called)  # NOT suppressed


if __name__ == "__main__":
    unittest.main()
