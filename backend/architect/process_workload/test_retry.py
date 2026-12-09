"""Regression tests for Bedrock invoke retry breadth (#106).

The old loop retried only when str(err) contained "server returned 401",
so ThrottlingException and 5xx fell straight through to a FAILED write.
These tests pin which errors retry, how many times, and that the backoff
budget stays inside the 10-minute Lambda timeout.

Stdlib unittest (no pytest dependency — see #100). boto3 is stubbed before
import because index.py builds its clients at import time, so no
credentials or network are needed:

  python3 -m unittest test_retry -v
"""
import importlib
import os
import sys
import types
import unittest
from unittest import mock


class _FakeTable:
    def __init__(self):
        self.updates = []

    def update_item(self, **kwargs):
        self.updates.append(kwargs)
        return {}


class _FakeAgent:
    """Raises a scripted exception on every invoke_agent call."""

    def __init__(self):
        self.error = None
        self.call_count = 0

    def invoke_agent(self, **kwargs):
        self.call_count += 1
        raise self.error


_TABLE = _FakeTable()
_AGENT = _FakeAgent()


def _install_boto3_stub():
    class _Resource:
        def Table(self, _name):
            return _TABLE

    def _client(name, *a, **k):
        if name == "bedrock-agent-runtime":
            return _AGENT
        return mock.MagicMock()

    fake = types.ModuleType("boto3")
    fake.resource = lambda *a, **k: _Resource()
    fake.client = _client
    fake.Session = lambda *a, **k: mock.MagicMock()
    sys.modules["boto3"] = fake


def _load_index():
    _install_boto3_stub()
    os.environ.setdefault("REQUESTS_TABLE", "test-table")
    os.environ.setdefault("AGENT_ID", "AGENT123")
    os.environ.setdefault("AGENT_ALIAS_ID", "ALIAS123")
    os.environ["POLICY_BUCKET"] = ""         # skip approved-services load
    os.environ["PRICING_SOURCE"] = "static"  # skip live pricing
    os.environ["GUARDRAIL_ENABLED"] = "false"
    import index
    return importlib.reload(index)


def _client_error(code):
    """A botocore-shaped ClientError stand-in: what matters to the code
    under test is response["Error"]["Code"]."""
    err = Exception(f"An error occurred ({code}) when calling InvokeAgent")
    err.response = {"Error": {"Code": code, "Message": "boom"}}
    return err


EVENT = {
    "requestId": "req-1",
    "customerName": "Acme",
    "workloadName": "wl",
    "workloadDescription": "a workload",
}


class _RetryTestBase(unittest.TestCase):
    def setUp(self):
        self.idx = _load_index()
        _AGENT.call_count = 0
        _AGENT.error = None
        _TABLE.updates = []

    def _run(self, error, context=None):
        _AGENT.error = error
        with mock.patch.object(self.idx.time, "sleep") as slept:
            self.idx.handler(EVENT, context)
        return slept

    def _final_status(self):
        """The status the handler last wrote to DynamoDB."""
        self.assertTrue(_TABLE.updates, "no DynamoDB write happened")
        return _TABLE.updates[-1]["ExpressionAttributeValues"][":s"]


class RetryableErrorsTest(_RetryTestBase):
    def test_throttling_retries_to_the_cap_then_reraises(self):
        slept = self._run(_client_error("ThrottlingException"))
        # Retried until attempts were exhausted...
        self.assertEqual(_AGENT.call_count, self.idx.MAX_ATTEMPTS)
        # ...sleeping between each attempt, but not after the last.
        self.assertEqual(slept.call_count, self.idx.MAX_ATTEMPTS - 1)
        # ...and the re-raise was caught by the handler, which recorded it.
        self.assertEqual(self._final_status(), "FAILED")

    def test_backoff_is_exponential_and_capped(self):
        slept = self._run(_client_error("ThrottlingException"))
        delays = [c.args[0] for c in slept.call_args_list]
        self.assertEqual(delays, [5, 10, 20])
        self.assertLessEqual(max(delays), self.idx.BACKOFF_MAX_SECONDS)

    def test_total_backoff_stays_inside_the_lambda_timeout(self):
        """process_fn's timeout is 600 s; the sleep budget must be a small
        slice of it, and no larger than the old 2 x 30 s worst case."""
        slept = self._run(_client_error("ThrottlingException"))
        total = sum(c.args[0] for c in slept.call_args_list)
        self.assertEqual(total, 35)
        self.assertLessEqual(total, self.idx.RETRY_BUDGET_SECONDS)
        self.assertLess(total, 60)   # old loop's worst case
        self.assertLess(total, 600)  # Lambda timeout

    def test_other_transient_codes_also_retry(self):
        for code in (
            "TooManyRequestsException",
            "ServiceUnavailable",
            "InternalServerError",
            "ModelTimeout",
        ):
            with self.subTest(code=code):
                _AGENT.call_count = 0
                _TABLE.updates = []
                self._run(_client_error(code))
                self.assertEqual(
                    _AGENT.call_count, self.idx.MAX_ATTEMPTS,
                    f"{code} should have retried",
                )

    def test_legacy_aoss_401_still_retries(self):
        self._run(Exception("server returned 401 from collection"))
        self.assertEqual(_AGENT.call_count, self.idx.MAX_ATTEMPTS)


class NonRetryableErrorsTest(_RetryTestBase):
    def test_validation_exception_does_not_retry(self):
        slept = self._run(_client_error("ValidationException"))
        self.assertEqual(_AGENT.call_count, 1)
        self.assertEqual(slept.call_count, 0)
        self.assertEqual(self._final_status(), "FAILED")

    def test_access_denied_does_not_retry(self):
        self._run(_client_error("AccessDeniedException"))
        self.assertEqual(_AGENT.call_count, 1)

    def test_resource_not_found_does_not_retry(self):
        self._run(_client_error("ResourceNotFoundException"))
        self.assertEqual(_AGENT.call_count, 1)

    def test_unrelated_exception_does_not_retry(self):
        self._run(ValueError("something structural"))
        self.assertEqual(_AGENT.call_count, 1)


class DeadlineFenceTest(_RetryTestBase):
    def test_no_retry_when_lambda_is_nearly_out_of_time(self):
        """Even a retryable error must not sleep past the invocation
        deadline — the DynamoDB status write still has to land."""
        ctx = mock.Mock()
        ctx.get_remaining_time_in_millis.return_value = 6_000  # 6 s left
        slept = self._run(_client_error("ThrottlingException"), context=ctx)
        self.assertEqual(_AGENT.call_count, 1)
        self.assertEqual(slept.call_count, 0)
        self.assertEqual(self._final_status(), "FAILED")

    def test_retries_when_ample_time_remains(self):
        ctx = mock.Mock()
        ctx.get_remaining_time_in_millis.return_value = 600_000
        self._run(_client_error("ThrottlingException"), context=ctx)
        self.assertEqual(_AGENT.call_count, self.idx.MAX_ATTEMPTS)


class ClassifierUnitTest(_RetryTestBase):
    def test_is_retryable_by_error_code(self):
        self.assertTrue(
            self.idx._is_retryable(_client_error("ThrottlingException"))
        )
        self.assertFalse(
            self.idx._is_retryable(_client_error("ValidationException"))
        )

    def test_is_retryable_by_exception_class_name(self):
        exc = type("ThrottlingException", (Exception,), {})
        self.assertTrue(self.idx._is_retryable(exc("throttled")))

    def test_error_code_on_plain_exception_is_empty(self):
        self.assertEqual(self.idx._error_code(ValueError("x")), "")

    def test_backoff_sequence(self):
        self.assertEqual(
            [self.idx._backoff_seconds(i) for i in range(5)],
            [5, 10, 20, 20, 20],
        )

    def test_sleep_within_budget_refuses_past_budget(self):
        with mock.patch.object(self.idx.time, "sleep") as slept:
            self.assertIsNone(
                self.idx._sleep_within_budget(20, 30, None)
            )
            slept.assert_not_called()

    def test_sleep_within_budget_allows_inside_budget(self):
        with mock.patch.object(self.idx.time, "sleep") as slept:
            self.assertEqual(
                self.idx._sleep_within_budget(5, 0, None), 5,
            )
            slept.assert_called_once_with(5)


if __name__ == "__main__":
    unittest.main()
