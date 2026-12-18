"""Regression tests for Decimal -> JSON serialization (#102).

The previous coercion was
    int(v) if hasattr(v, "as_integer_ratio") else v
whose predicate is true for Decimal, float AND int, so any fractional
value was silently truncated (monthlyCost Decimal('1234.56') -> 1234).

Stdlib unittest (no pytest dependency — see #100). boto3 is stubbed before
import because index.py builds its DynamoDB table handle at import time,
so no credentials or network are needed:

  python3 -m unittest test_decimal_serialization -v
"""
import importlib
import json
import os
import sys
import types
import unittest
from decimal import Decimal


class _FakeTable:
    """Records the last Key requested and returns a canned item."""

    def __init__(self):
        self.item = None
        self.last_key = None

    def get_item(self, **kwargs):
        self.last_key = kwargs.get("Key")
        return {"Item": self.item} if self.item is not None else {}


_TABLE = _FakeTable()


def _install_boto3_stub():
    class _Resource:
        def Table(self, _name):
            return _TABLE

    fake = types.ModuleType("boto3")
    fake.resource = lambda *a, **k: _Resource()
    fake.client = lambda *a, **k: None
    sys.modules["boto3"] = fake


def _load_index():
    _install_boto3_stub()
    os.environ.setdefault("REQUESTS_TABLE", "test-table")
    import index
    return importlib.reload(index)


def _body(item):
    """Run the handler over an owned item and parse the response body."""
    idx = _load_index()
    _TABLE.item = {**item, "requestedBy": "test-user"}
    resp = idx.handler(
        {
            "pathParameters": {"requestId": "r1"},
            "requestContext": {
                "authorizer": {"jwt": {"claims": {"sub": "test-user"}}}
            },
        },
        None,
    )
    assert resp["statusCode"] == 200, resp
    return json.loads(resp["body"]), resp["body"]


class DecimalSerializationTest(unittest.TestCase):
    def test_fractional_decimal_round_trips(self):
        parsed, _ = _body({"monthlyCost": Decimal("1234.56")})
        self.assertEqual(parsed["monthlyCost"], 1234.56)
        # The specific old-behaviour failure.
        self.assertNotEqual(parsed["monthlyCost"], 1234)

    def test_integral_decimal_stays_int(self):
        parsed, raw = _body({"count": Decimal("5")})
        self.assertEqual(parsed["count"], 5)
        self.assertIsInstance(parsed["count"], int)
        # Serialized as 5, not 5.0.
        self.assertIn('"count": 5', raw)
        self.assertNotIn("5.0", raw)

    def test_mixed_item_preserves_every_type(self):
        parsed, _ = _body({
            "monthlyCost": Decimal("1234.56"),
            "yearlyCost": Decimal("14814.72"),
            "count": Decimal("5"),
            "status": "COMPLETED",
            "createdAt": Decimal("1730000000"),
        })
        self.assertEqual(parsed["monthlyCost"], 1234.56)
        self.assertEqual(parsed["yearlyCost"], 14814.72)
        self.assertEqual(parsed["count"], 5)
        self.assertIsInstance(parsed["count"], int)
        self.assertEqual(parsed["status"], "COMPLETED")
        self.assertEqual(parsed["createdAt"], 1730000000)
        self.assertIsInstance(parsed["createdAt"], int)

    def test_nested_decimal_round_trips(self):
        """The old comprehension was top-level only, so nested Decimals
        raised a TypeError from json.dumps. The encoder handles depth."""
        parsed, _ = _body({
            "breakdown": {"compute": Decimal("99.99")},
            "items": [Decimal("1.5"), Decimal("2")],
        })
        self.assertEqual(parsed["breakdown"]["compute"], 99.99)
        self.assertEqual(parsed["items"], [1.5, 2])

    def test_small_fraction_not_floored_to_zero(self):
        parsed, _ = _body({"monthlyCost": Decimal("0.42")})
        self.assertEqual(parsed["monthlyCost"], 0.42)

    def test_encoder_rejects_unknown_types(self):
        idx = _load_index()
        with self.assertRaises(TypeError):
            json.dumps({"x": object()}, cls=idx.DecimalEncoder)


class NotFoundStillWorksTest(unittest.TestCase):
    def test_missing_item_is_404(self):
        idx = _load_index()
        _TABLE.item = None
        resp = idx.handler({"pathParameters": {"requestId": "nope"}}, None)
        self.assertEqual(resp["statusCode"], 404)

    def test_missing_request_id_is_400(self):
        idx = _load_index()
        resp = idx.handler({"pathParameters": {}}, None)
        self.assertEqual(resp["statusCode"], 400)


if __name__ == "__main__":
    unittest.main()
