"""Regression tests for generate_cfn (#102 class + #106 class, second site).

Two defects of classes already fixed elsewhere on this branch, both
originally present here:

  1. cfnStarted is read back out of DynamoDB as decimal.Decimal, and
     Decimal is not a subclass of int or float, so the guard
     `isinstance(started, (int, float))` was always False. The 202 "still
     generating" early-return was unreachable and every poll re-triggered
     a fresh Bedrock generation. CfnStartedDecimalPinTest is the pin: it
     FAILS against the unfixed handler, which self-invokes instead of
     short-circuiting.
  2. invoke_model had SDK retries disabled and no application retry loop,
     so one throttle failed the generation outright.

Stdlib unittest (no pytest dependency — see #100). boto3 is stubbed before
import because index.py builds its clients at import time, so no
credentials or network are needed:

  python3 -m unittest test_generate_cfn_hardening -v

The pin alone, which is the one that must fail on unfixed code:

  python3 -m unittest test_generate_cfn_hardening.CfnStartedDecimalPinTest -v
"""
import importlib
import io
import json
import os
import sys
import time
import types
import unittest
from decimal import Decimal
from unittest import mock


class _FakeTable:
    def __init__(self):
        self.item = {}
        self.updates = []

    def get_item(self, **kwargs):
        return {"Item": dict(self.item)} if self.item else {}

    def update_item(self, **kwargs):
        self.updates.append(kwargs)
        return {}


class _FakeBedrock:
    """Scripted bedrock-runtime stand-in.

    Raises self.error on every call when set, otherwise returns a
    well-formed invoke_model response.
    """

    def __init__(self):
        self.error = None
        self.call_count = 0
        self.payloads = []
        self.template = json.dumps({
            "AWSTemplateFormatVersion": "2010-09-09",
            "Resources": {},
        })

    def invoke_model(self, **kwargs):
        self.call_count += 1
        self.payloads.append(json.loads(kwargs["body"]))
        if self.error is not None:
            raise self.error
        payload = {
            "content": [{"text": self.template}],
            "stop_reason": "end_turn",
        }
        return {"body": io.BytesIO(json.dumps(payload).encode("utf-8"))}


class _FakeLambdaClient:
    def __init__(self):
        self.invocations = []

    def invoke(self, **kwargs):
        self.invocations.append(kwargs)
        return {}


class _FakeS3:
    """S3 stand-in. generate_presigned_url must return a real str: the
    console URL runs it through urllib.parse.quote_plus, which rejects a
    MagicMock."""

    def __init__(self):
        self.objects = []

    def put_object(self, **kwargs):
        self.objects.append(kwargs)
        return {}

    def generate_presigned_url(self, _op, Params=None, ExpiresIn=None):
        params = Params or {}
        return (
            f"https://{params.get('Bucket', 'b')}.s3.amazonaws.com/"
            f"{params.get('Key', 'k')}?X-Amz-Expires={ExpiresIn}"
        )


_TABLE = _FakeTable()
_BEDROCK = _FakeBedrock()
_LAMBDA = _FakeLambdaClient()
_S3 = _FakeS3()


def _install_boto3_stub():
    class _Resource:
        def Table(self, _name):
            return _TABLE

    def _client(name, *a, **k):
        if name == "bedrock-runtime":
            return _BEDROCK
        if name == "lambda":
            return _LAMBDA
        if name == "s3":
            return _S3
        return mock.MagicMock()

    fake = types.ModuleType("boto3")
    fake.resource = lambda *a, **k: _Resource()
    fake.client = _client
    fake.Session = lambda *a, **k: mock.MagicMock()
    sys.modules["boto3"] = fake


def _load_index():
    _install_boto3_stub()
    os.environ.setdefault("REQUESTS_TABLE", "test-table")
    os.environ.setdefault("CFN_BUCKET", "test-bucket")
    import index
    return importlib.reload(index)


def _client_error(code):
    """A botocore-shaped ClientError stand-in: what matters to the code
    under test is response["Error"]["Code"]."""
    err = Exception(f"An error occurred ({code}) when calling InvokeModel")
    err.response = {"Error": {"Code": code, "Message": "boom"}}
    return err


def _poll_event(request_id="req-1"):
    """An API Gateway poll for the CFN status (the sync handler path)."""
    return {
        "requestContext": {
            "http": {"method": "POST"},
            "authorizer": {"jwt": {"claims": {"cognito:username": "owner-1"}}},
        },
        "body": json.dumps({"requestId": request_id}),
    }


class _Base(unittest.TestCase):
    def setUp(self):
        self.idx = _load_index()
        _TABLE.item = {}
        _TABLE.updates = []
        _BEDROCK.call_count = 0
        _BEDROCK.payloads = []
        _BEDROCK.error = None
        _LAMBDA.invocations = []
        _S3.objects = []
        self.ctx = mock.Mock()
        self.ctx.function_name = "GenerateCfnFn"
        self.ctx.get_remaining_time_in_millis.return_value = 600_000

    def _generating_item(self, started):
        """A COMPLETED architecture whose CFN generation is in flight."""
        item = {"requestedBy": "owner-1", "status": "COMPLETED", "cfnStatus": "GENERATING"}
        if started is not None:
            item["cfnStarted"] = started
        _TABLE.item = item

    def _poll(self):
        return self.idx.handler(_poll_event(), self.ctx)

    def assertShortCircuited(self, result):
        """202 GENERATING with no side effects: no status write, no
        self-invoke, no Bedrock call."""
        self.assertEqual(result["statusCode"], 202)
        self.assertEqual(
            json.loads(result["body"])["cfnStatus"], "GENERATING",
        )
        self.assertEqual(
            _LAMBDA.invocations, [],
            "handler self-invoked: a duplicate Bedrock generation was "
            "triggered for an in-flight request",
        )
        self.assertEqual(
            _TABLE.updates, [],
            "handler rewrote cfnStarted for an in-flight request",
        )
        self.assertEqual(
            _BEDROCK.call_count, 0, "handler invoked Bedrock directly",
        )

    def assertReTriggered(self, result):
        """202 GENERATING after marking the row and self-invoking."""
        self.assertEqual(result["statusCode"], 202)
        self.assertEqual(len(_LAMBDA.invocations), 1)
        self.assertEqual(len(_TABLE.updates), 1)
        self.assertEqual(
            _TABLE.updates[0]["ExpressionAttributeValues"][":s"],
            "GENERATING",
        )


class CfnStartedDecimalPinTest(_Base):
    """THE PIN for defect 1.

    Against the unfixed handler these fail: isinstance(Decimal, (int,
    float)) is False, so the guard never fires, the handler falls through,
    writes cfnStarted again and self-invokes — a fresh Bedrock generation
    on every single poll.
    """

    def test_fresh_decimal_cfnstarted_short_circuits(self):
        # Exactly what DynamoDB hands back for a Number attribute.
        self._generating_item(Decimal(str(time.time())))
        self.assertShortCircuited(self._poll())

    def test_repeated_polls_never_retrigger(self):
        """The cost defect is per-poll, so pin more than one poll."""
        self._generating_item(Decimal(str(time.time())))
        for _ in range(5):
            self.assertShortCircuited(self._poll())

    def test_decimal_is_not_int_or_float(self):
        """Documents the root cause the pin above depends on."""
        started = Decimal(str(time.time()))
        self.assertFalse(isinstance(started, (int, float)))
        self.assertIsNotNone(self.idx._epoch_seconds(started))


class StaleGenerationTest(_Base):
    """The discriminating half: the pin must not pass by simply never
    re-triggering. A genuinely stuck request still gets re-triggered."""

    def test_stale_decimal_cfnstarted_retriggers(self):
        self._generating_item(Decimal(str(time.time() - 3600)))
        self.assertReTriggered(self._poll())

    def test_boundary_just_inside_the_window_short_circuits(self):
        self._generating_item(Decimal(str(time.time() - 299)))
        self.assertShortCircuited(self._poll())

    def test_boundary_just_outside_the_window_retriggers(self):
        self._generating_item(Decimal(str(time.time() - 301)))
        self.assertReTriggered(self._poll())

    def test_missing_cfnstarted_retriggers(self):
        self._generating_item(None)
        self.assertReTriggered(self._poll())

    def test_unparseable_cfnstarted_retriggers(self):
        self._generating_item("not-a-timestamp")
        self.assertReTriggered(self._poll())

    def test_boolean_cfnstarted_retriggers(self):
        # bool passes isinstance(x, int); corrupt data must not wedge the
        # request at 202 forever.
        self._generating_item(True)
        self.assertReTriggered(self._poll())


class EpochCoercionTest(_Base):
    def test_accepts_the_numeric_types_dynamodb_and_callers_produce(self):
        for value in (
            Decimal("1700000000.5"), Decimal("1700000000"),
            1700000000, 1700000000.5, "1700000000.5", " 1700000000 ",
        ):
            with self.subTest(value=value):
                self.assertEqual(
                    self.idx._epoch_seconds(value), 1700000000.5
                    if str(value).strip().endswith(".5") else 1700000000.0,
                )

    def test_rejects_non_timestamps(self):
        for value in (None, "", "abc", True, False, [], {}, object()):
            with self.subTest(value=value):
                self.assertIsNone(self.idx._epoch_seconds(value))

    def test_float_cfnstarted_still_works(self):
        """The one input the old guard handled must not regress."""
        self._generating_item(time.time())
        self.assertShortCircuited(self._poll())

    def test_int_cfnstarted_still_works(self):
        self._generating_item(int(time.time()))
        self.assertShortCircuited(self._poll())


class DecimalEncoderTest(_Base):
    def test_integral_and_fractional_decimals(self):
        encoded = json.dumps(
            {"a": Decimal("5"), "b": Decimal("1234.56")},
            cls=self.idx.DecimalEncoder,
        )
        self.assertEqual(json.loads(encoded), {"a": 5, "b": 1234.56})
        self.assertIn('"a": 5', encoded)  # not 5.0

    def test_completed_response_serialises_decimal_attributes(self):
        """The COMPLETED branch echoes DDB attributes straight into
        json.dumps; a numeric one must not raise TypeError."""
        _TABLE.item = {
            "requestedBy": "owner-1",
            "status": "COMPLETED", "cfnStatus": "COMPLETED",
            "cfnPreview": "AWSTemplateFormatVersion: '2010-09-09'",
            "cfnUrl": "https://example/dl", "consoleUrl": "https://example/c",
            "monthlyCost": Decimal("1234.56"),
        }
        result = self.idx.handler(_poll_event(), self.ctx)
        self.assertEqual(result["statusCode"], 200)
        self.assertEqual(
            json.loads(result["body"])["cfnStatus"], "COMPLETED",
        )


class _GenerateBase(_Base):
    """Exercises the async path, _generate, where invoke_model lives."""

    def setUp(self):
        super().setUp()
        _TABLE.item = {
            "requestedBy": "owner-1", "status": "COMPLETED", "architecture": "an architecture",
        }

    def _run_generate(self, error=None, context=mock.sentinel.default):
        _BEDROCK.error = error
        if context is mock.sentinel.default:
            context = self.ctx
        with mock.patch.object(self.idx.time, "sleep") as slept:
            self.idx._generate("req-1", context)
        return slept

    def _final_status(self):
        self.assertTrue(_TABLE.updates, "no DynamoDB write happened")
        return _TABLE.updates[-1]["ExpressionAttributeValues"][":s"]


class RetryableErrorsTest(_GenerateBase):
    def test_throttling_retries_to_the_cap_then_reraises(self):
        slept = self._run_generate(_client_error("ThrottlingException"))
        # Retried until attempts were exhausted...
        self.assertEqual(_BEDROCK.call_count, self.idx.MAX_ATTEMPTS)
        # ...sleeping between each attempt, but not after the last.
        self.assertEqual(slept.call_count, self.idx.MAX_ATTEMPTS - 1)
        # ...and the re-raise was caught by _generate, which recorded it.
        self.assertEqual(self._final_status(), "FAILED")

    def test_backoff_is_exponential_and_capped(self):
        slept = self._run_generate(_client_error("ThrottlingException"))
        delays = [c.args[0] for c in slept.call_args_list]
        self.assertEqual(delays, [5, 10, 20])
        self.assertLessEqual(max(delays), self.idx.BACKOFF_MAX_SECONDS)

    def test_total_backoff_stays_inside_the_lambda_timeout(self):
        """GenerateCfnFn's timeout is 600 s (compute.py) and the client
        read_timeout is 300 s; the sleep budget must be a small slice."""
        slept = self._run_generate(_client_error("ThrottlingException"))
        total = sum(c.args[0] for c in slept.call_args_list)
        self.assertEqual(total, 35)
        self.assertLessEqual(total, self.idx.RETRY_BUDGET_SECONDS)
        # One full read_timeout plus the whole sleep budget still fits.
        self.assertLess(total + 300, 600)

    def test_other_transient_codes_also_retry(self):
        for code in (
            "TooManyRequestsException",
            "ServiceUnavailable",
            "InternalServerError",
            "ModelTimeout",
            "ModelNotReadyException",
        ):
            with self.subTest(code=code):
                _BEDROCK.call_count = 0
                _TABLE.updates = []
                self._run_generate(_client_error(code))
                self.assertEqual(
                    _BEDROCK.call_count, self.idx.MAX_ATTEMPTS,
                    f"{code} should have retried",
                )

    def test_modeled_exception_class_name_retries(self):
        exc = type("ThrottlingException", (Exception,), {})
        self._run_generate(exc("throttled"))
        self.assertEqual(_BEDROCK.call_count, self.idx.MAX_ATTEMPTS)


class NonRetryableErrorsTest(_GenerateBase):
    def test_validation_exception_does_not_retry(self):
        slept = self._run_generate(_client_error("ValidationException"))
        self.assertEqual(_BEDROCK.call_count, 1)
        self.assertEqual(slept.call_count, 0)
        self.assertEqual(self._final_status(), "FAILED")

    def test_access_denied_does_not_retry(self):
        self._run_generate(_client_error("AccessDeniedException"))
        self.assertEqual(_BEDROCK.call_count, 1)

    def test_resource_not_found_does_not_retry(self):
        self._run_generate(_client_error("ResourceNotFoundException"))
        self.assertEqual(_BEDROCK.call_count, 1)

    def test_unrelated_exception_does_not_retry(self):
        self._run_generate(ValueError("something structural"))
        self.assertEqual(_BEDROCK.call_count, 1)

    def test_unauthorized_does_not_retry(self):
        """No "server returned 401" clause here: this site has no
        knowledge base, so a 401 is a real auth failure."""
        self._run_generate(Exception("server returned 401"))
        self.assertEqual(_BEDROCK.call_count, 1)


class DeadlineFenceTest(_GenerateBase):
    def test_no_retry_when_lambda_is_nearly_out_of_time(self):
        """Even a retryable error must not sleep past the deadline — the
        cfnStatus=FAILED write still has to land."""
        self.ctx.get_remaining_time_in_millis.return_value = 6_000
        slept = self._run_generate(_client_error("ThrottlingException"))
        self.assertEqual(_BEDROCK.call_count, 1)
        self.assertEqual(slept.call_count, 0)
        self.assertEqual(self._final_status(), "FAILED")

    def test_retries_when_ample_time_remains(self):
        self.ctx.get_remaining_time_in_millis.return_value = 600_000
        self._run_generate(_client_error("ThrottlingException"))
        self.assertEqual(_BEDROCK.call_count, self.idx.MAX_ATTEMPTS)

    def test_missing_context_does_not_break_retries(self):
        """_generate is also reachable with context=None."""
        self._run_generate(_client_error("ThrottlingException"), context=None)
        self.assertEqual(_BEDROCK.call_count, self.idx.MAX_ATTEMPTS)


class GenerateSuccessTest(_GenerateBase):
    def test_first_attempt_success_does_not_sleep(self):
        slept = self._run_generate()
        self.assertEqual(_BEDROCK.call_count, 1)
        self.assertEqual(slept.call_count, 0)
        self.assertEqual(self._final_status(), "COMPLETED")
        # The template really was uploaded, so the COMPLETED assertion
        # above is not passing on an empty path.
        self.assertEqual(len(_S3.objects), 1)
        self.assertEqual(
            json.loads(_S3.objects[0]["Body"])["AWSTemplateFormatVersion"],
            "2010-09-09",
        )

    def test_uses_enough_output_budget_for_realistic_templates(self):
        self._run_generate()
        self.assertEqual(len(_BEDROCK.payloads), 1)
        self.assertGreaterEqual(_BEDROCK.payloads[0]["max_tokens"], 32000)

    def test_recovers_after_a_transient_failure(self):
        """The point of the fix: a throttle no longer fails the run."""
        calls = {"n": 0}
        original = _BEDROCK.invoke_model

        def flaky(**kwargs):
            calls["n"] += 1
            if calls["n"] == 1:
                _BEDROCK.call_count += 1
                raise _client_error("ThrottlingException")
            return original(**kwargs)

        with mock.patch.object(_BEDROCK, "invoke_model", flaky):
            with mock.patch.object(self.idx.time, "sleep") as slept:
                self.idx._generate("req-1", self.ctx)
        self.assertEqual(slept.call_count, 1)
        self.assertEqual(self._final_status(), "COMPLETED")


class ClassifierUnitTest(_Base):
    def test_is_retryable_by_error_code(self):
        self.assertTrue(
            self.idx._is_retryable(_client_error("ThrottlingException"))
        )
        self.assertFalse(
            self.idx._is_retryable(_client_error("ValidationException"))
        )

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

    def test_retry_budget_matches_the_documented_arithmetic(self):
        delays = [
            self.idx._backoff_seconds(i)
            for i in range(self.idx.MAX_ATTEMPTS - 1)
        ]
        self.assertEqual(sum(delays), self.idx.RETRY_BUDGET_SECONDS)


class GeneratedTemplateSecurityTest(_Base):
    def test_rejects_wildcard_iam_policy(self):
        template = json.dumps({
            "AWSTemplateFormatVersion": "2010-09-09",
            "Resources": {
                "Role": {
                    "Type": "AWS::IAM::Role",
                    "Properties": {
                        "Policies": [{
                            "PolicyName": "bad",
                            "PolicyDocument": {
                                "Statement": [{
                                    "Effect": "Allow",
                                    "Action": "*",
                                    "Resource": "*",
                                }],
                            },
                        }],
                    },
                },
            },
        })
        with self.assertRaisesRegex(ValueError, "wildcard privilege"):
            self.idx._validate_generated_template(template)

    def test_accepts_one_whole_response_json_fence(self):
        template = json.dumps({
            "AWSTemplateFormatVersion": "2010-09-09",
            "Resources": {},
        })
        normalized = self.idx._validate_generated_template(
            "```json\n%s\n```" % template
        )
        self.assertEqual(json.loads(normalized)["Resources"], {})

    def test_rejects_prose_around_a_json_fence(self):
        template = json.dumps({
            "AWSTemplateFormatVersion": "2010-09-09",
            "Resources": {},
        })
        with self.assertRaisesRegex(ValueError, "not valid CloudFormation JSON"):
            self.idx._validate_generated_template(
                "Here is the template:\n```json\n%s\n```" % template
            )

    def test_rejects_multiple_json_fences(self):
        template = json.dumps({
            "AWSTemplateFormatVersion": "2010-09-09",
            "Resources": {},
        })
        with self.assertRaisesRegex(ValueError, "not valid CloudFormation JSON"):
            self.idx._validate_generated_template(
                "```json\n%s\n```\n```json\n%s\n```" % (template, template)
            )

    def test_rejects_public_ingress(self):
        template = json.dumps({
            "AWSTemplateFormatVersion": "2010-09-09",
            "Resources": {
                "Ingress": {
                    "Type": "AWS::EC2::SecurityGroupIngress",
                    "Properties": {"CidrIp": "0.0.0.0/0"},
                },
            },
        })
        with self.assertRaisesRegex(ValueError, "public ingress"):
            self.idx._validate_generated_template(template)

    def test_intrinsic_cidr_and_access_control_do_not_crash_validator(self):
        template = json.dumps({
            "AWSTemplateFormatVersion": "2010-09-09",
            "Resources": {
                "Ingress": {
                    "Type": "AWS::EC2::SecurityGroupIngress",
                    "Properties": {"CidrIp": {"Ref": "AllowedCidr"}},
                },
                "Bucket": {
                    "Type": "AWS::S3::Bucket",
                    "Properties": {"AccessControl": {"Ref": "BucketAcl"}},
                },
            },
        })
        normalized = self.idx._validate_generated_template(template)
        self.assertEqual(len(json.loads(normalized)["Resources"]), 2)

    def test_rejects_public_database_string_true(self):
        template = json.dumps({
            "AWSTemplateFormatVersion": "2010-09-09",
            "Resources": {
                "Database": {
                    "Type": "AWS::RDS::DBInstance",
                    "Properties": {"PubliclyAccessible": "true"},
                },
            },
        })
        with self.assertRaisesRegex(ValueError, "public database"):
            self.idx._validate_generated_template(template)

    def test_accepts_and_normalizes_private_template(self):
        template = json.dumps({
            "AWSTemplateFormatVersion": "2010-09-09",
            "Resources": {
                "Bucket": {"Type": "AWS::S3::Bucket", "Properties": {}},
            },
        })
        normalized = self.idx._validate_generated_template(template)
        self.assertEqual(json.loads(normalized)["Resources"]["Bucket"]["Type"], "AWS::S3::Bucket")


def _template(resources):
    return json.dumps({
        "AWSTemplateFormatVersion": "2010-09-09",
        "Resources": resources,
    })


def _bucket_policy(principal):
    """A bucket policy resource that grants s3:GetObject to `principal`."""
    return {
        "Policy": {
            "Type": "AWS::S3::BucketPolicy",
            "Properties": {
                "Bucket": {"Ref": "Bucket"},
                "PolicyDocument": {
                    "Version": "2012-10-17",
                    "Statement": [{
                        "Effect": "Allow",
                        "Principal": principal,
                        "Action": "s3:GetObject",
                        "Resource": {"Fn::Sub": "${Bucket.Arn}/*"},
                    }],
                },
            },
        },
    }


def _bucket_with_block(config):
    return {
        "Bucket": {
            "Type": "AWS::S3::Bucket",
            "Properties": {"PublicAccessBlockConfiguration": config},
        },
    }


_POLICY_PRINCIPAL_PATH = (
    r"Resources\.Policy\.Properties\.PolicyDocument\.Statement\[0\]\.Principal"
)
_PAB_PATH = r"Resources\.Bucket\.Properties\.PublicAccessBlockConfiguration"

# One role in the deploying account, built from pseudo parameters so the
# sample carries no account ID.
_SCOPED_ROLE_ARN = {
    "Fn::Sub": "arn:${AWS::Partition}:iam::${AWS::AccountId}:role/reader",
}

_ALL_BLOCKED = {
    "BlockPublicAcls": True,
    "BlockPublicPolicy": True,
    "IgnorePublicAcls": True,
    "RestrictPublicBuckets": True,
}


class PublicPrincipalTest(_Base):
    """A Principal that names every caller is rejected in each common shape,
    not only as the bare string "*". IAM treats "*" and {"AWS": "*"} the
    same: both include anonymous callers."""

    def assertWildcardPrincipal(self, template, path=_POLICY_PRINCIPAL_PATH):
        with self.assertRaisesRegex(
            ValueError,
            rf"^Generated template contains wildcard privilege at {path}$",
        ):
            self.idx._validate_generated_template(template)

    def test_rejects_aws_wildcard_object(self):
        self.assertWildcardPrincipal(_template(_bucket_policy({"AWS": "*"})))

    def test_rejects_aws_wildcard_list(self):
        self.assertWildcardPrincipal(_template(_bucket_policy({"AWS": ["*"]})))

    def test_rejects_equivalent_nesting(self):
        cases = {
            "bare string, the existing rule": "*",
            "wildcard next to a scoped principal": {"AWS": [_SCOPED_ROLE_ARN, "*"]},
            "wildcard inside Fn::If": {
                "AWS": {"Fn::If": ["ShareWidely", "*", _SCOPED_ROLE_ARN]},
            },
            "map wrapped in Fn::If": {
                "Fn::If": ["ShareWidely", {"AWS": "*"}, {"AWS": _SCOPED_ROLE_ARN}],
            },
            "nested list": {"AWS": [["*"]]},
            "another principal type": {"Service": "*"},
        }
        for name, principal in cases.items():
            with self.subTest(case=name):
                self.assertWildcardPrincipal(_template(_bucket_policy(principal)))

    def test_rejects_a_wildcard_built_from_a_longer_string(self):
        """Fn::Sub renders "${Empty}*" as "*", so a Principal string fails
        when it contains "*" anywhere, not only when it equals "*". IAM does
        not allow a partial wildcard in a principal name or ARN, so the
        second case is rejected before it can reach deployment."""
        cases = {
            "Fn::Sub that renders the wildcard": {
                "AWS": {"Fn::Sub": ["${Empty}*", {"Empty": ""}]},
            },
            "partial wildcard in a role ARN": {
                "AWS": {"Fn::Sub": "arn:${AWS::Partition}:iam::${AWS::AccountId}:role/*"},
            },
        }
        for name, principal in cases.items():
            with self.subTest(case=name):
                self.assertWildcardPrincipal(_template(_bucket_policy(principal)))

    def test_rejects_wildcard_principal_in_role_trust_policy(self):
        template = _template({
            "Role": {
                "Type": "AWS::IAM::Role",
                "Properties": {
                    "AssumeRolePolicyDocument": {
                        "Version": "2012-10-17",
                        "Statement": [{
                            "Effect": "Allow",
                            "Principal": {"AWS": "*"},
                            "Action": "sts:AssumeRole",
                        }],
                    },
                },
            },
        })
        self.assertWildcardPrincipal(
            template,
            r"Resources\.Role\.Properties\.AssumeRolePolicyDocument"
            r"\.Statement\[0\]\.Principal",
        )

    def test_accepts_scoped_principals(self):
        cases = {
            "scoped role ARN": {"AWS": _SCOPED_ROLE_ARN},
            "list of scoped role ARNs": {
                "AWS": [_SCOPED_ROLE_ARN, {"Fn::GetAtt": ["ReaderRole", "Arn"]}],
            },
            "service principal": {"Service": "cloudfront.amazonaws.com"},
            "Fn::Sub with a variable map and no wildcard": {
                "AWS": {"Fn::Sub": [
                    "arn:${AWS::Partition}:iam::${Account}:root",
                    {"Account": {"Ref": "AWS::AccountId"}},
                ]},
            },
        }
        for name, principal in cases.items():
            with self.subTest(case=name):
                normalized = self.idx._validate_generated_template(
                    _template(_bucket_policy(principal))
                )
                statement = json.loads(normalized)["Resources"]["Policy"][
                    "Properties"]["PolicyDocument"]["Statement"][0]
                self.assertEqual(statement["Principal"], principal)


class PublicAccessBlockTest(_Base):
    """S3 Block Public Access stays fully on in a generated template."""

    # Spelled out here, not read from index.py, so a typo there fails.
    SETTINGS = (
        "BlockPublicAcls",
        "BlockPublicPolicy",
        "IgnorePublicAcls",
        "RestrictPublicBuckets",
    )

    def validate(self, config):
        return self.idx._validate_generated_template(
            _template(_bucket_with_block(config))
        )

    def test_rejects_each_setting_set_to_false(self):
        for name in self.SETTINGS:
            with self.subTest(setting=name):
                with self.assertRaisesRegex(
                    ValueError,
                    r"^Generated template contains a disabled S3 public access "
                    rf"block setting at {_PAB_PATH}\.{name}$",
                ):
                    self.validate(dict(_ALL_BLOCKED, **{name: False}))

    def test_rejects_string_false(self):
        """CloudFormation also accepts "false" for a Boolean property."""
        for value in ("false", "False"):
            with self.subTest(value=value):
                with self.assertRaisesRegex(
                    ValueError,
                    rf"disabled S3 public access block setting at "
                    rf"{_PAB_PATH}\.BlockPublicPolicy$",
                ):
                    self.validate(dict(_ALL_BLOCKED, BlockPublicPolicy=value))

    def test_rejects_a_missing_setting(self):
        """Only true turns a setting on, so leaving one out leaves it off."""
        for name in self.SETTINGS:
            with self.subTest(setting=name):
                config = {k: v for k, v in _ALL_BLOCKED.items() if k != name}
                with self.assertRaisesRegex(
                    ValueError,
                    r"^Generated template contains an incomplete S3 public access "
                    rf"block at {_PAB_PATH}: {name} must be true$",
                ):
                    self.validate(config)

    def test_rejects_a_setting_that_cannot_be_verified(self):
        """A Ref or Fn::If could resolve to false at deploy time."""
        for value in (
            {"Ref": "RestrictParam"},
            {"Fn::If": ["Strict", True, False]},
            None,
        ):
            with self.subTest(value=value):
                with self.assertRaisesRegex(
                    ValueError,
                    rf"incomplete S3 public access block at {_PAB_PATH}: "
                    r"RestrictPublicBuckets must be true$",
                ):
                    self.validate(dict(_ALL_BLOCKED, RestrictPublicBuckets=value))

    def test_rejects_a_false_setting_wherever_it_appears(self):
        cases = {
            "access point": (
                {
                    "AccessPoint": {
                        "Type": "AWS::S3::AccessPoint",
                        "Properties": {
                            "Bucket": {"Ref": "Bucket"},
                            "PublicAccessBlockConfiguration": dict(
                                _ALL_BLOCKED, IgnorePublicAcls=False,
                            ),
                        },
                    },
                },
                r"Resources\.AccessPoint\.Properties"
                r"\.PublicAccessBlockConfiguration\.IgnorePublicAcls",
            ),
            "custom resource property": (
                {
                    "Settings": {
                        "Type": "Custom::BucketSettings",
                        "Properties": {
                            "ServiceToken": {"Fn::GetAtt": ["SettingsFn", "Arn"]},
                            "BlockPublicAcls": False,
                        },
                    },
                },
                r"Resources\.Settings\.Properties\.BlockPublicAcls",
            ),
        }
        for name, (resources, path) in cases.items():
            with self.subTest(case=name):
                with self.assertRaisesRegex(
                    ValueError,
                    r"^Generated template contains a disabled S3 public access "
                    rf"block setting at {path}$",
                ):
                    self.idx._validate_generated_template(_template(resources))

    def test_accepts_all_four_settings_true(self):
        for config in (_ALL_BLOCKED, {name: "true" for name in self.SETTINGS}):
            with self.subTest(config=config):
                normalized = json.loads(self.validate(config))
                self.assertEqual(
                    normalized["Resources"]["Bucket"]["Properties"][
                        "PublicAccessBlockConfiguration"],
                    config,
                )


class ValidationBeforeStorageTest(_GenerateBase):
    """_generate validates the model output before put_object, the presigned
    URLs and the COMPLETED write, so a rejected template is never stored or
    offered for download or deployment."""

    def test_rejected_template_is_never_stored_or_returned(self):
        original = _BEDROCK.template
        self.addCleanup(setattr, _BEDROCK, "template", original)
        cases = {
            "wildcard principal object": (
                _template(_bucket_policy({"AWS": "*"})),
                "wildcard privilege",
            ),
            "public access block setting false": (
                _template(_bucket_with_block(
                    dict(_ALL_BLOCKED, BlockPublicPolicy=False),
                )),
                "disabled S3 public access block",
            ),
        }
        for name, (template, reason) in cases.items():
            with self.subTest(case=name):
                _TABLE.updates = []
                _S3.objects = []
                _BEDROCK.template = template
                self._run_generate()
                self.assertEqual(_S3.objects, [], "a rejected template was stored")
                self.assertEqual(len(_TABLE.updates), 1)
                values = _TABLE.updates[0]["ExpressionAttributeValues"]
                self.assertEqual(values[":s"], "FAILED")
                self.assertIn(reason, values[":e"])
                # No download URL, console URL or preview reached the row,
                # so the poll handler has nothing to return.
                self.assertNotIn(":u", values)
                self.assertNotIn(":c", values)
                self.assertNotIn(":p", values)

        # Positive control on the same harness: a compliant template with the
        # same resource shapes is stored and completed, so the assertions
        # above are not passing on a path that never stores anything.
        _TABLE.updates = []
        _S3.objects = []
        _BEDROCK.template = _template(dict(
            _bucket_policy({"AWS": _SCOPED_ROLE_ARN}),
            **_bucket_with_block(_ALL_BLOCKED),
        ))
        self._run_generate()
        self.assertEqual(len(_S3.objects), 1)
        self.assertEqual(self._final_status(), "COMPLETED")


if __name__ == "__main__":
    unittest.main()
