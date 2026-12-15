"""Tests for _extract_total — the monthly/annual cost total parser.

Regression coverage for the bug where a per-unit rate ("$0.100/hr") was
stored as the monthly total because the old regex anchored on the
"Monthly Cost" section *header* and grabbed the first "$" after it.
"""
import os
import sys
import types
import unittest
from unittest import mock


def _load_index():
    """Import index.py with boto3 and the required env stubbed out.

    index.py builds boto3 clients and reads env at import time. Mirrors the
    load helper in the sibling test modules. Run this module on its own
    (`python3 -m unittest test_extract_total`); the process_workload test
    modules each install their own import-time stubs, so a combined discover
    run has a pre-existing cross-module isolation issue that predates and is
    unrelated to this file.
    """
    boto3 = types.ModuleType("boto3")
    boto3.resource = lambda *a, **k: mock.MagicMock()
    boto3.client = lambda *a, **k: mock.MagicMock()
    boto3.Session = lambda *a, **k: mock.MagicMock()
    sys.modules["boto3"] = boto3
    os.environ.setdefault("REQUESTS_TABLE", "test-table")
    os.environ.setdefault("AGENT_ID", "AGENT123")
    os.environ.setdefault("AGENT_ALIAS_ID", "ALIAS123")
    os.environ.setdefault("POLICY_BUCKET", "")
    os.environ.setdefault("PRICING_SOURCE", "static")
    os.environ.setdefault("GUARDRAIL_ENABLED", "false")
    sys.modules.pop("index", None)
    import index
    return index


index = _load_index()
_extract_total = index._extract_total


# A fictional cost estimate (Example Corp). Reproduces the exact shapes
# the model emits: a hourly unit rate, a table with an "Est. Monthly Cost"
# column, a "**TOTAL (excl. UNVERIFIED items)**" row, and an annual table
# with discounted variants.
SAMPLE_ESTIMATE = """\
### Assumptions
- EC2: 4x example-size app servers (~$0.100/hr commercial on-demand) running 24/7

### Monthly Cost Breakdown

| Service | Usage Assumption | Unit Cost | Est. Monthly Cost |
|---|---|---|---|
| **EC2 App Tier** | 4x example-size | ~$0.100/hr | ~$500 |
| **Aurora MySQL** | example DB class | ~$0.50/hr | ~$300 |
| **TOTAL (excl. UNVERIFIED items)** | | | **~$10,000/month** |

### Annual Cost

| Scenario | Annual Cost |
|---|---|
| On-Demand (no discounts active) | **~$120,000/year** |
| With 1-year EC2 Compute Savings Plan | **~$117,000/year (est.)** |
| Combined Savings Plan + Aurora RI | **~$114,000/year (est.)** |
"""


class ExtractTotalTest(unittest.TestCase):
    def test_monthly_total_not_hourly_rate(self):
        # The bug: this returned "$0.100" (the EC2 /hr rate). It must be the
        # /month total instead.
        self.assertEqual(_extract_total(SAMPLE_ESTIMATE, "monthly"), "$10,000")

    def test_annual_total_prefers_undiscounted_headline(self):
        # Among the /year figures, the largest (undiscounted) is the headline.
        self.assertEqual(_extract_total(SAMPLE_ESTIMATE, "annual"), "$120,000")

    def test_hourly_rate_alone_is_not_a_total(self):
        self.assertEqual(
            _extract_total("EC2 costs ~$0.100/hr on-demand.", "monthly"), ""
        )

    def test_line_item_without_period_unit_is_not_a_total(self):
        # A bare "~$500" column value has no /month suffix, so it's skipped.
        self.assertEqual(_extract_total("| EC2 | ~$500 |", "monthly"), "")

    def test_prefers_total_row_over_larger_non_total(self):
        text = (
            "Data transfer could reach $50,000/month at peak.\n"
            "Total: $12,000/month.\n"
        )
        self.assertEqual(_extract_total(text, "monthly"), "$12,000")

    def test_per_month_wording_variants(self):
        self.assertEqual(
            _extract_total("Total cost is $2,500 per month.", "monthly"),
            "$2,500",
        )
        self.assertEqual(
            _extract_total("Estimated total: $30,000 per year.", "annual"),
            "$30,000",
        )

    def test_decimal_monthly_total(self):
        self.assertEqual(
            _extract_total("Total: $1,234.56/mo", "monthly"), "$1,234.56"
        )

    def test_empty_and_missing(self):
        self.assertEqual(_extract_total("", "monthly"), "")
        self.assertEqual(_extract_total("No dollar figures here.", "annual"), "")

    def test_unknown_period_returns_empty(self):
        self.assertEqual(_extract_total(SAMPLE_ESTIMATE, "weekly"), "")


if __name__ == "__main__":
    unittest.main()
