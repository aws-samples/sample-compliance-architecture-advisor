"""#152 regression: the approved-services parser must match its own entries.

Three entries in policies/approved-services/approved-services.md carry a
parenthesised qualifier:

    - **Amazon Aurora (PostgreSQL or MySQL)** ...
    - **Amazon ElastiCache (Redis)** ...
    - **Elastic Load Balancing (ALB/NLB)** ...

A model writes `**Amazon Aurora**`, not the parenthesised form, so exact
string comparison in `_flag_unapproved_services` reports an approved
service as unapproved. That is a false flag on the compliance guardrail:
it accuses a compliant recommendation.

Stdlib unittest (no pytest dep — see #100). boto3 + env are stubbed so
index.py imports without the Lambda runtime.

  cd backend/architect/process_workload && python3 -m unittest test_approved_matching -v
"""
import os
import sys
import types
import unittest
from unittest import mock


def _load_index():
    """Import index.py with boto3 and the required env stubbed out."""
    boto3 = types.ModuleType("boto3")
    boto3.resource = lambda *a, **k: mock.MagicMock()
    boto3.client = lambda *a, **k: mock.MagicMock()
    sys.modules["boto3"] = boto3

    botocore = types.ModuleType("botocore")
    botocore_config = types.ModuleType("botocore.config")
    botocore_config.Config = lambda *a, **k: None
    botocore.config = botocore_config
    sys.modules["botocore"] = botocore
    sys.modules["botocore.config"] = botocore_config

    import os
    os.environ.setdefault("REQUESTS_TABLE", "t")
    os.environ.setdefault("AGENT_ID", "a")
    os.environ.setdefault("AGENT_ALIAS_ID", "b")
    os.environ.setdefault("POLICY_BUCKET", "bucket")

    sys.modules.pop("index", None)
    import index
    return index


index = _load_index()


# The three real parenthesised entries, verbatim from
# policies/approved-services/approved-services.md, plus one plain entry
# as a control.
APPROVED_DOC_ENTRIES = [
    "amazon aurora (postgresql or mysql)",
    "amazon elasticache (redis)",
    "elastic load balancing (alb/nlb)",
    "amazon s3",
]


def _seed_names():
    """The cache contents a CORRECT parser produces from the entries above.

    Computed here with a local regex rather than by calling the module's
    own helper. Calling production code to build the fixture would make
    these tests raise AttributeError against the unfixed module -- an
    ERROR, not an assertion failure -- and a test that errors proves
    nothing about the defect. This keeps the expected state an independent
    statement of what the parser owes its callers.
    """
    import re as _re
    names = set()
    for entry in APPROVED_DOC_ENTRIES:
        full = entry.strip().lower()
        names.add(full)
        bare = _re.sub(r"\s*\([^)]*\)", "", full).strip()
        if bare:
            names.add(bare)
    return names


class TestApprovedServiceMatching(unittest.TestCase):
    """The defect: an approved service, named the way a model names it,
    must not be reported as unapproved."""

    def setUp(self):
        index._APPROVED_CACHE.clear()
        index._APPROVED_CACHE["names"] = _seed_names()

    def tearDown(self):
        index._APPROVED_CACHE.clear()

    def test_aurora_without_qualifier_is_approved(self):
        flagged = index._flag_unapproved_services(
            "Use **Amazon Aurora** for the relational store."
        )
        self.assertEqual(
            flagged, [],
            "Amazon Aurora is approved (as 'Amazon Aurora (PostgreSQL or "
            "MySQL)') but was flagged unapproved",
        )

    def test_elasticache_without_qualifier_is_approved(self):
        flagged = index._flag_unapproved_services(
            "Add **Amazon ElastiCache** in front of the database."
        )
        self.assertEqual(flagged, [])

    def test_elb_without_qualifier_is_approved(self):
        flagged = index._flag_unapproved_services(
            "Terminate TLS at **Elastic Load Balancing**."
        )
        self.assertEqual(flagged, [])

    def test_qualified_form_still_matches(self):
        """A model that *does* emit the full parenthesised name must also
        pass. Guards against a fix that swaps one exact-match failure for
        another."""
        flagged = index._flag_unapproved_services(
            "Use **Amazon Aurora (PostgreSQL or MySQL)** here."
        )
        self.assertEqual(flagged, [])

    def test_plain_entry_still_matches(self):
        """Control: entries without a qualifier must keep working."""
        flagged = index._flag_unapproved_services("Store objects in **Amazon S3**.")
        self.assertEqual(flagged, [])

    def test_genuinely_unapproved_service_is_still_flagged(self):
        """The guardrail must not be neutered. A service absent from the
        approved doc must still be reported — otherwise a fix that returns
        [] unconditionally would pass every other test here."""
        flagged = index._flag_unapproved_services(
            "Use **Amazon Timestream** for metrics."
        )
        self.assertEqual(flagged, ["amazon timestream"])

    def test_unapproved_still_flagged_alongside_approved(self):
        """Mixed output: the approved one is cleared, the unapproved one
        survives."""
        flagged = index._flag_unapproved_services(
            "Use **Amazon Aurora** with **Amazon Timestream** for metrics."
        )
        self.assertEqual(flagged, ["amazon timestream"])

    def test_model_added_qualifier_is_still_flagged(self):
        """The asymmetry that protects the guardrail.

        Stripping is for qualifiers the DOC carries and the model omits.
        A qualifier the MODEL adds can change compliance meaning: the doc
        approves "Amazon RDS" but lists Single-AZ RDS for production as not
        approved. If matching stripped the model's side too, this would be
        silently cleared."""
        index._APPROVED_CACHE["names"] = {"amazon rds"}
        flagged = index._flag_unapproved_services(
            "Use **Amazon RDS (Single-AZ)** for the database."
        )
        self.assertEqual(
            flagged, ["amazon rds (single-az)"],
            "a model-added qualifier must NOT be stripped: doing so clears "
            "non-compliant configurations the approved doc excludes",
        )


class TestEndToEndFromRealDoc(unittest.TestCase):
    """The defect as a user meets it: parse the REAL approved-services doc,
    then ask whether a plausible recommendation is flagged.

    The class above seeds the cache with an already-correct variant set, so
    it verifies the compare step in isolation. This one drives
    _load_approved_services over the shipped document, which is the only
    way to catch the parse-side defect without stubbing the thing under
    test.
    """

    # process_workload -> architect -> backend -> repo root (4 levels).
    _REPO_ROOT = os.path.abspath(__file__)
    for _ in range(4):
        _REPO_ROOT = os.path.dirname(_REPO_ROOT)
    DOC_PATH = os.path.join(
        _REPO_ROOT, "policies", "approved-services", "approved-services.md"
    )

    def setUp(self):
        index._APPROVED_CACHE.clear()
        if not os.path.isfile(self.DOC_PATH):
            self.skipTest("approved-services.md not found at %s" % self.DOC_PATH)
        with open(self.DOC_PATH, "rb") as fh:
            self._body = fh.read()

    def tearDown(self):
        index._APPROVED_CACHE.clear()

    def _load_from_real_doc(self):
        fake = mock.MagicMock()
        fake.read.return_value = self._body
        with mock.patch.object(index.s3, "get_object", return_value={"Body": fake}):
            return index._load_approved_services()

    def test_aurora_recommendation_is_not_false_flagged(self):
        """#152 exactly: the doc approves Aurora, a model writes
        '**Amazon Aurora**', and the guardrail must stay silent."""
        index._APPROVED_CACHE["names"] = self._load_from_real_doc()
        self.assertEqual(
            index._flag_unapproved_services(
                "Use **Amazon Aurora** for the relational store."
            ),
            [],
        )

    def test_elasticache_recommendation_is_not_false_flagged(self):
        index._APPROVED_CACHE["names"] = self._load_from_real_doc()
        self.assertEqual(
            index._flag_unapproved_services("Add **Amazon ElastiCache** for caching."), []
        )

    def test_elb_recommendation_is_not_false_flagged(self):
        index._APPROVED_CACHE["names"] = self._load_from_real_doc()
        self.assertEqual(
            index._flag_unapproved_services("Terminate TLS at **Elastic Load Balancing**."),
            [],
        )

    def test_guardrail_still_fires_on_a_service_absent_from_the_doc(self):
        """The counterweight: a real parse must not clear everything."""
        index._APPROVED_CACHE["names"] = self._load_from_real_doc()
        self.assertEqual(
            index._flag_unapproved_services("Use **Amazon Timestream** for metrics."),
            ["amazon timestream"],
        )


class TestParserProducesQualifiedNames(unittest.TestCase):
    """Companion check at the parse layer: whatever _load_approved_services
    returns must be matchable by the unqualified name a model emits."""

    DOC = """# Approved Services

### Approved

- **Amazon Aurora (PostgreSQL or MySQL)** - Preferred relational database.
- **Amazon S3** - Object storage.

### Not Approved

- **Amazon SimpleDB** - Deprecated.
"""

    def setUp(self):
        index._APPROVED_CACHE.clear()

    def tearDown(self):
        index._APPROVED_CACHE.clear()

    def _parse(self):
        body = self.DOC.encode("utf-8")
        fake = mock.MagicMock()
        fake.read.return_value = body
        with mock.patch.object(index.s3, "get_object", return_value={"Body": fake}):
            return index._load_approved_services()

    def test_unqualified_alias_is_present(self):
        """'amazon aurora' must be an entry in its own right.

        Asserted with assertIn, not a startswith disjunction: the raw
        qualified entry "amazon aurora (postgresql or mysql)" also passes
        startswith("amazon aurora"), so a disjunction is satisfied by the
        unfixed parser and can never detect the defect."""
        names = self._parse()
        self.assertIn(
            "amazon aurora", names,
            "parser must register the unqualified alias: %s" % sorted(names),
        )

    def test_qualified_form_also_retained(self):
        """Both forms live in the set, so the doc's own spelling matches."""
        names = self._parse()
        self.assertIn("amazon aurora (postgresql or mysql)", names)

    def test_generalises_beyond_the_three_known_entries(self):
        """The class, not the instances.

        A qualified entry absent from today's approved-services.md must
        also work. This is the assertion that fails a hardcoded
        three-name lookup table, and therefore the one proving the fix is
        general rather than special-cased."""
        self.DOC = """# Approved Services

### Approved

- **Amazon MSK (Kafka)** - Managed streaming.
"""
        names = self._parse()
        self.assertIn("amazon msk", names)
        index._APPROVED_CACHE["names"] = names
        self.assertEqual(
            index._flag_unapproved_services("Use **Amazon MSK** for streaming."), []
        )

    def test_not_approved_section_still_excluded(self):
        """Guards the existing exclusion behavior."""
        names = self._parse()
        self.assertFalse(
            any("simpledb" in n for n in names),
            "Not Approved entries must stay excluded: %s" % sorted(names),
        )


if __name__ == "__main__":
    unittest.main()
