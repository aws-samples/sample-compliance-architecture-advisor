"""#137 idempotency tests for generate_cfn (S3): dispatch CAS + worker guards.

Run:  cd backend/architect/generate_cfn && python3 -m unittest test_idempotency_cfn -v
Stdlib unittest only. All AWS calls mocked.
"""
import importlib.util
import json
import re
import sys
import types
import unittest
from unittest import mock


def _cond_fail():
    err = Exception("conditional check failed")
    err.response = {"Error": {"Code": "ConditionalCheckFailedException"}}
    return err


def _assert_written_timestamp_is_int(case, kwargs):
    """#137 F6 write-side type fence: cfnStarted must be written as a plain
    int, never a bool (bool is an int subclass, so `isinstance(x, int)` alone
    would let True through) and never a float/Decimal/str."""
    written = kwargs["ExpressionAttributeValues"][":t"]
    case.assertIsInstance(written, int)
    case.assertNotIsInstance(written, bool)


def _load(table, bedrock=None, s3=None, lambda_client=None):
    import os
    clients = {
        "bedrock-runtime": bedrock or mock.MagicMock(),
        "s3": s3 or mock.MagicMock(),
        "lambda": lambda_client or mock.MagicMock(),
    }
    fake_boto3 = types.SimpleNamespace(
        resource=lambda *_a, **_k: types.SimpleNamespace(Table=lambda *_a2, **_k2: table),
        client=lambda svc, **_k: clients.get(svc, mock.MagicMock()),
    )
    env = {"REQUESTS_TABLE": "t", "CFN_BUCKET": "b"}
    with mock.patch.dict(os.environ, env), \
         mock.patch.dict(sys.modules, {"boto3": fake_boto3}):
        spec = importlib.util.spec_from_file_location("s3_gen", "index.py")
        module = importlib.util.module_from_spec(spec)
        spec.loader.exec_module(module)
    return module


def _post_event(request_id="r1"):
    return {
        "requestContext": {
            "http": {"method": "POST"},
            "authorizer": {"jwt": {"claims": {"cognito:username": "owner-1"}}},
        },
        "body": json.dumps({"requestId": request_id}),
    }


class TestDispatchCAS(unittest.TestCase):
    def _completed_item(self):
        return {"status": "COMPLETED", "cfnStatus": None}

    def test_fresh_row_claims_with_attribute_not_exists(self):
        """No cfnStarted yet -> CAS uses the absent-attribute leg (D8)."""
        table = mock.MagicMock()
        table.get_item.return_value = {"Item": {"requestedBy": "owner-1", "status": "COMPLETED"}}
        lam = mock.MagicMock()
        mod = _load(table, lambda_client=lam)
        ctx = types.SimpleNamespace(function_name="fn")
        resp = mod.handler(_post_event(), ctx)
        self.assertEqual(resp["statusCode"], 202)
        kwargs = table.update_item.call_args.kwargs
        self.assertEqual(kwargs["ConditionExpression"],
                         "attribute_not_exists(cfnStarted) OR cfnStarted = :observed")
        # absent attribute -> the sentinel, so only the not_exists leg can pass
        self.assertEqual(kwargs["ExpressionAttributeValues"][":observed"], "__ABSENT__")
        _assert_written_timestamp_is_int(self, kwargs)
        self.assertEqual(lam.invoke.call_count, 1)

    def test_stale_row_claims_cas_on_observed_value(self):
        """Stale GENERATING -> CAS pins the OBSERVED raw value (type-agnostic)."""
        table = mock.MagicMock()
        # stringly-typed legacy timestamp: the exact shape a naive isinstance
        # or numeric ConditionExpression would mishandle
        table.get_item.return_value = {"Item": {"requestedBy": "owner-1", 
            "status": "COMPLETED", "cfnStatus": "GENERATING", "cfnStarted": "12345",
        }}
        lam = mock.MagicMock()
        mod = _load(table, lambda_client=lam)
        resp = mod.handler(_post_event(), types.SimpleNamespace(function_name="fn"))
        self.assertEqual(resp["statusCode"], 202)
        kwargs = table.update_item.call_args.kwargs
        self.assertEqual(kwargs["ConditionExpression"],
                         "attribute_not_exists(cfnStarted) OR cfnStarted = :observed")
        self.assertEqual(kwargs["ExpressionAttributeValues"][":observed"], "12345")
        _assert_written_timestamp_is_int(self, kwargs)
        self.assertEqual(lam.invoke.call_count, 1)

    def test_cas_loss_returns_202_and_no_invoke(self):
        """AC5/D9: the loser of the race never launches a generation."""
        table = mock.MagicMock()
        table.get_item.return_value = {"Item": {"requestedBy": "owner-1", 
            "status": "COMPLETED", "cfnStatus": "GENERATING", "cfnStarted": "12345",
        }}
        table.update_item.side_effect = _cond_fail()
        lam = mock.MagicMock()
        mod = _load(table, lambda_client=lam)
        with self.assertLogs(level="INFO") as cap:
            resp = mod.handler(_post_event(), types.SimpleNamespace(function_name="fn"))
        self.assertEqual(resp["statusCode"], 202)
        self.assertEqual(json.loads(resp["body"])["cfnStatus"], "GENERATING")
        self.assertEqual(lam.invoke.call_count, 0)  # the load-bearing assertion
        events = [r.message for r in cap.records if "duplicate_suppressed" in r.message]
        self.assertEqual(len(events), 1)
        evt = json.loads(events[0])
        self.assertIsNone(evt["keyFingerprint"])  # AC8: null on the CAS path

    def test_fresh_generating_decimal_202s_without_write(self):
        """F1: a FRESH GENERATING row read back in its PRODUCTION type
        (decimal.Decimal, which is what boto3's resource interface returns for
        every DynamoDB Number) must 202 with no write and no invoke.

        This is the test that certifies the defect. It previously fixtured
        int(time.time()), which the main-era `isinstance(started, (int, float))`
        guard DOES match — so it passed while the production path was broken:
        Decimal subclasses neither int nor float, so that guard never fired
        against a real row and every 5s poll fell through to the CAS, won its
        own CAS, and launched another Bedrock generation. With the Decimal
        fixture the pass depends on the #137 F1 _coerce_epoch fence.
        """
        import decimal
        import time as _time
        table = mock.MagicMock()
        table.get_item.return_value = {"Item": {"requestedBy": "owner-1", 
            "status": "COMPLETED", "cfnStatus": "GENERATING",
            "cfnStarted": decimal.Decimal(str(_time.time())),
        }}
        lam = mock.MagicMock()
        mod = _load(table, lambda_client=lam)
        resp = mod.handler(_post_event(), types.SimpleNamespace(function_name="fn"))
        self.assertEqual(resp["statusCode"], 202)
        self.assertEqual(json.loads(resp["body"])["cfnStatus"], "GENERATING")
        table.update_item.assert_not_called()
        self.assertEqual(lam.invoke.call_count, 0)

    def test_stale_generating_decimal_falls_through_to_cas(self):
        """F1 counterpart: a STALE Decimal row must still re-trigger. The new
        fence must not swallow the legitimate stuck-row path (BC claim 3)."""
        import decimal
        import time as _time
        stale = decimal.Decimal(str(_time.time() - 400))
        table = mock.MagicMock()
        table.get_item.return_value = {"Item": {"requestedBy": "owner-1", 
            "status": "COMPLETED", "cfnStatus": "GENERATING", "cfnStarted": stale,
        }}
        lam = mock.MagicMock()
        mod = _load(table, lambda_client=lam)
        resp = mod.handler(_post_event(), types.SimpleNamespace(function_name="fn"))
        self.assertEqual(resp["statusCode"], 202)
        kwargs = table.update_item.call_args.kwargs
        self.assertEqual(kwargs["ConditionExpression"],
                         "attribute_not_exists(cfnStarted) OR cfnStarted = :observed")
        # the CAS pins the raw observed Decimal, unconverted
        self.assertEqual(kwargs["ExpressionAttributeValues"][":observed"], stale)
        _assert_written_timestamp_is_int(self, kwargs)
        self.assertEqual(lam.invoke.call_count, 1)

    def test_failed_row_is_not_swallowed_by_the_freshness_fence(self):
        """The F1 fence is scoped to GENERATING. A FAILED row with a recent
        cfnStarted must still re-trigger, not report a phantom GENERATING."""
        import decimal
        import time as _time
        table = mock.MagicMock()
        table.get_item.return_value = {"Item": {"requestedBy": "owner-1", 
            "status": "COMPLETED", "cfnStatus": "FAILED",
            "cfnStarted": decimal.Decimal(str(_time.time())),
        }}
        lam = mock.MagicMock()
        mod = _load(table, lambda_client=lam)
        resp = mod.handler(_post_event(), types.SimpleNamespace(function_name="fn"))
        self.assertEqual(resp["statusCode"], 202)
        self.assertEqual(table.update_item.call_count, 1)
        self.assertEqual(lam.invoke.call_count, 1)


class TestCoerceEpoch(unittest.TestCase):
    """F1 helper: coercion, not type-sniffing, across every shape a writer
    (or a corrupt row) can put in cfnStarted."""

    def test_numeric_shapes_coerce(self):
        import decimal
        mod = _load(mock.MagicMock())
        self.assertEqual(mod._coerce_epoch(1700000000), 1700000000.0)
        self.assertEqual(mod._coerce_epoch(1700000000.5), 1700000000.5)
        self.assertEqual(mod._coerce_epoch(decimal.Decimal("1700000000.5")), 1700000000.5)
        self.assertEqual(mod._coerce_epoch("1700000000"), 1700000000.0)
        self.assertEqual(mod._coerce_epoch(" 1700000000.5 "), 1700000000.5)

    def test_unusable_shapes_return_none(self):
        import decimal
        mod = _load(mock.MagicMock())
        for bad in (None, True, False, "", "abc", "NaN", {}, [], object(),
                    float("inf"), float("-inf"), decimal.Decimal("NaN"),
                    "inf", "-inf"):
            self.assertIsNone(mod._coerce_epoch(bad), repr(bad))


class TestWorkerGuards(unittest.TestCase):
    def test_entry_guard_terminal_row_no_bedrock(self):
        """AC9: duplicate delivery on a terminal row -> zero Bedrock calls,
        zero status writes."""
        table = mock.MagicMock()
        table.get_item.return_value = {"Item": {"requestedBy": "owner-1", "cfnStatus": "COMPLETED"}}
        bedrock = mock.MagicMock()
        mod = _load(table, bedrock=bedrock)
        with self.assertLogs(level="INFO") as cap:
            mod._generate("r1")
        bedrock.invoke_model.assert_not_called()
        table.update_item.assert_not_called()
        events = [r for r in cap.records if "duplicate_suppressed" in r.getMessage()]
        self.assertEqual(len(events), 1)  # AC8 at the S3 worker

    def test_entry_guard_failed_row_no_bedrock(self):
        table = mock.MagicMock()
        table.get_item.return_value = {"Item": {"requestedBy": "owner-1", "cfnStatus": "FAILED"}}
        bedrock = mock.MagicMock()
        mod = _load(table, bedrock=bedrock)
        mod._generate("r1")
        bedrock.invoke_model.assert_not_called()
        table.update_item.assert_not_called()

    def test_completed_write_is_conditional_on_generating(self):
        """L8b: the COMPLETED write carries cfnStatus = :generating."""
        table = mock.MagicMock()
        table.get_item.return_value = {"Item": {"requestedBy": "owner-1", 
            "cfnStatus": "GENERATING",
            "architecture": "an architecture",
        }}
        bedrock = mock.MagicMock()
        body = mock.MagicMock()
        body.read.return_value = json.dumps({
            "content": [{"text": json.dumps({
                "AWSTemplateFormatVersion": "2010-09-09",
                "Resources": {},
            })}],
            "stop_reason": "end_turn",
        })
        bedrock.invoke_model.return_value = {"body": body}
        s3 = mock.MagicMock()
        s3.generate_presigned_url.return_value = "https://example.test/presigned"
        mod = _load(table, bedrock=bedrock, s3=s3)
        mod._generate("r1")
        completed = [c for c in table.update_item.call_args_list
                     if c.kwargs["ExpressionAttributeValues"].get(":s") == "COMPLETED"]
        self.assertEqual(len(completed), 1)
        self.assertEqual(completed[0].kwargs.get("ConditionExpression"),
                         "cfnStatus = :generating")

    def test_failed_write_is_conditional_and_swallows_rejection(self):
        """L8b: FAILED write conditional; a rejected COMPLETED write cannot be
        resurrected by the FAILED path either."""
        table = mock.MagicMock()
        table.get_item.return_value = {"Item": {"requestedBy": "owner-1", 
            "cfnStatus": "GENERATING", "architecture": "x",
        }}
        bedrock = mock.MagicMock()
        bedrock.invoke_model.side_effect = RuntimeError("model down")
        mod = _load(table, bedrock=bedrock)
        mod._generate("r1")  # must not raise
        failed = [c for c in table.update_item.call_args_list
                  if c.kwargs["ExpressionAttributeValues"].get(":s") == "FAILED"]
        self.assertEqual(len(failed), 1)
        self.assertEqual(failed[0].kwargs.get("ConditionExpression"),
                         "cfnStatus = :generating")

    def test_resurrection_rejected(self):
        """AC9: a late retry whose terminal write is rejected must swallow the
        ConditionalCheckFailedException, never resurrect."""
        table = mock.MagicMock()
        table.get_item.return_value = {"Item": {"requestedBy": "owner-1", 
            "cfnStatus": "GENERATING", "architecture": "x",
        }}
        table.update_item.side_effect = _cond_fail()
        bedrock = mock.MagicMock()
        body = mock.MagicMock()
        body.read.return_value = json.dumps({
            "content": [{"text": json.dumps({
                "AWSTemplateFormatVersion": "2010-09-09",
                "Resources": {},
            })}],
            "stop_reason": "end_turn",
        })
        bedrock.invoke_model.return_value = {"body": body}
        s3 = mock.MagicMock()
        s3.generate_presigned_url.return_value = "https://example.test/presigned"
        mod = _load(table, bedrock=bedrock, s3=s3)
        mod._generate("r1")  # must not raise


    def test_entry_guard_read_is_strongly_consistent(self):
        """The async worker must not miss a terminal winner's status."""
        table = mock.MagicMock()
        table.get_item.return_value = {"Item": {"requestedBy": "owner-1", "cfnStatus": "COMPLETED"}}
        mod = _load(table)
        mod._generate("r1")
        self.assertIs(table.get_item.call_args.kwargs.get("ConsistentRead"), True)


class TestFutureDatedFence(unittest.TestCase):
    def test_future_dated_decimal_does_not_wedge(self):
        """review-r2 minor 1: a finite future cfnStarted must NOT read as
        perpetually fresh - it falls through to the CAS instead of 202ing
        forever."""
        from decimal import Decimal
        import time as _t
        table = mock.MagicMock()
        table.get_item.return_value = {"Item": {"requestedBy": "owner-1", 
            "status": "COMPLETED", "cfnStatus": "GENERATING",
            "cfnStarted": Decimal(_t.time() + 3600),
        }}
        lam = mock.MagicMock()
        mod = _load(table, lambda_client=lam)
        resp = mod.handler(_post_event(), types.SimpleNamespace(function_name="fn"))
        self.assertEqual(resp["statusCode"], 202)
        table.update_item.assert_called_once()  # CAS fired (re-claim), no wedge
        self.assertEqual(lam.invoke.call_count, 1)


class TestS3KeyScoping(unittest.TestCase):
    """F2: put_object is unconditional while the terminal DDB write is
    conditional, so a duplicate worker on a deterministic key would replace the
    bytes behind the winner's already-stored presigned URL."""

    KEY_SHAPE = re.compile(r"^templates/r1/\d+-[0-9a-f]{8}/template\.json$")

    def _run_generate(self, terminal_write_rejected=False):
        table = mock.MagicMock()
        table.get_item.return_value = {"Item": {"requestedBy": "owner-1", 
            "cfnStatus": "GENERATING", "architecture": "x",
        }}
        if terminal_write_rejected:
            table.update_item.side_effect = _cond_fail()
        bedrock = mock.MagicMock()
        body = mock.MagicMock()
        body.read.return_value = json.dumps({
            "content": [{"text": json.dumps({
                "AWSTemplateFormatVersion": "2010-09-09",
                "Resources": {},
            })}],
            "stop_reason": "end_turn",
        })
        bedrock.invoke_model.return_value = {"body": body}
        s3 = mock.MagicMock()
        # presigned URL derived from the key, so a stored URL is traceable to
        # the object the invocation actually wrote
        s3.generate_presigned_url.side_effect = (
            lambda _op, Params=None, **_k: f"https://example.test/{Params['Key']}"
        )
        mod = _load(table, bedrock=bedrock, s3=s3)
        mod._generate("r1")
        put_keys = [c.kwargs["Key"] for c in s3.put_object.call_args_list]
        presigned_keys = [c.kwargs["Params"]["Key"]
                          for c in s3.generate_presigned_url.call_args_list]
        return table, put_keys, presigned_keys

    def test_key_is_invocation_scoped_and_unique_per_run(self):
        """Two _generate runs for the SAME requestId -> two distinct S3 keys."""
        _t1, put1, _p1 = self._run_generate()
        _t2, put2, _p2 = self._run_generate()
        self.assertEqual(len(put1), 1)
        self.assertEqual(len(put2), 1)
        self.assertRegex(put1[0], self.KEY_SHAPE)
        self.assertRegex(put2[0], self.KEY_SHAPE)
        self.assertNotEqual(put1[0], put2[0])  # the load-bearing assertion

    def test_presigned_urls_reference_this_invocations_object(self):
        """Every URL handed to DynamoDB must point at the bytes THIS run
        wrote — otherwise scoping the key would just move the divergence."""
        _table, put_keys, presigned_keys = self._run_generate()
        self.assertEqual(len(presigned_keys), 2)  # download_url + template_url
        self.assertEqual(set(presigned_keys), {put_keys[0]})

    def test_rejected_duplicate_cannot_replace_winners_bytes(self):
        """The winner stores a URL for ITS key; a duplicate whose conditional
        COMPLETED write is rejected writes a different key and swallows the
        rejection, so the winner's URL still resolves to the winner's bytes."""
        winner_table, winner_put, _wp = self._run_generate()
        completed = [c for c in winner_table.update_item.call_args_list
                     if c.kwargs["ExpressionAttributeValues"].get(":s") == "COMPLETED"]
        self.assertEqual(len(completed), 1)
        stored_url = completed[0].kwargs["ExpressionAttributeValues"][":u"]
        self.assertIn(winner_put[0], stored_url)

        # duplicate worker: terminal write rejected, must not raise
        loser_table, loser_put, loser_presigned = self._run_generate(
            terminal_write_rejected=True)
        self.assertNotEqual(loser_put[0], winner_put[0])
        self.assertNotIn(winner_put[0], loser_presigned)
        # the CCF path still swallows (no exception escaped _generate) and the
        # loser never wrote to the winner's key
        self.assertTrue(loser_table.update_item.call_args_list)


if __name__ == "__main__":
    unittest.main()
