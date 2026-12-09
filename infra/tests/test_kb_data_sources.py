"""#151 regression: every policy prefix must be a KB data source.

`scripts/sync-policies.sh` uploads the whole `policies/` tree to the policy
bucket, but only prefixes wired as Bedrock KB data sources are ever indexed.
`policies/reference-architectures/` was uploaded and never indexed, so
ArchitectIQ could not ground recommendations in FORGE's own prescribed
architectures.

This is the KB-prefix contract test proposed in #133: it asserts that every
top-level directory under `policies/` is covered by some data source's
`inclusionPrefixes`, so adding a new policy directory without wiring it up
fails here rather than silently producing an un-retrievable document.

Asserts over the SYNTHESIZED template, not the Python. `cdk synth` alone
stays green through a missing data source - the resource simply is not
there - so compiling proves nothing about this defect.

Prerequisite (the template must exist):

    source .venv/bin/activate
    cd infra && cdk synth ForgeKnowledgeBase --context config=<kb-enabled-config>

Run:

    cd infra && python3 -m unittest test_kb_data_sources -v

Stdlib unittest, no pytest (see #100).
"""
import json
import os
import unittest

HERE = os.path.dirname(os.path.abspath(__file__))
INFRA_DIR = os.path.dirname(HERE)
REPO_ROOT = os.path.dirname(INFRA_DIR)
TEMPLATE = os.path.join(INFRA_DIR, "cdk.out", "ForgeKnowledgeBase.template.json")
POLICIES_DIR = os.path.join(REPO_ROOT, "policies")

DATA_SOURCE_TYPE = "AWS::Bedrock::DataSource"

# Bedrock quota L-679D8304, "(Knowledge Bases) Data sources per knowledge
# base": 5, and NOT adjustable. Verified in us-east-1.
#
# The commonly-quoted 200 is a DIFFERENT quota, L-F02D918A, "(Managed
# Knowledge Bases) Data sources per knowledge base". It does not apply:
# FORGE's KB is type=VECTOR on OPENSEARCH_SERVERLESS, i.e. a
# customer-managed vector store, so the 5 governs.
#
# Exceeding it is not a soft failure. CreateDataSource fails on the sixth
# resource mid-update, leaving ForgeKnowledgeBase in UPDATE_ROLLBACK - the
# stack owning the AOSS collection and the live agent alias. `cdk synth`
# stays perfectly green either way, which is why this has to be asserted.
MAX_DATA_SOURCES_PER_KB = 5

# Top-level policies/ directories that are uploaded by sync-policies.sh but
# deliberately NOT indexed, because the five slots are full. Removing one
# from this list requires freeing a slot - an S3 layout change (several
# directories under one shared parent prefix) or a second knowledge base.
# `inclusion_prefixes` accepts at most one item per data source, so this
# cannot be solved by listing more prefixes on an existing source.
KNOWN_UNINDEXED = ("deployment/", "networking/", "security/")


def _load_template():
    if not os.path.isfile(TEMPLATE):
        raise unittest.SkipTest(
            "ForgeKnowledgeBase not synthed. Run: cd infra && "
            "cdk synth ForgeKnowledgeBase --context config=jcdimagg"
        )
    with open(TEMPLATE) as fh:
        return json.load(fh)


def _inclusion_prefixes(template):
    """Every inclusionPrefix across all KB data sources, flattened."""
    prefixes = []
    for res in template.get("Resources", {}).values():
        if res.get("Type") != DATA_SOURCE_TYPE:
            continue
        cfg = (
            res.get("Properties", {})
            .get("DataSourceConfiguration", {})
            .get("S3Configuration", {})
        )
        prefixes.extend(cfg.get("InclusionPrefixes", []) or [])
    return prefixes


class TestKbDataSources(unittest.TestCase):
    @classmethod
    def setUpClass(cls):
        cls.template = _load_template()
        cls.prefixes = _inclusion_prefixes(cls.template)
        if not cls.prefixes:
            raise unittest.SkipTest(
                "Knowledge Base is disabled in the synthesized config; "
                "run this contract suite against a config with "
                "features.knowledge_base=true"
            )

    def test_reference_architectures_is_indexed(self):
        """#151 exactly: the prefix must be wired as a data source.

        Without it, three-tier-web.md and serverless-api.md sit in the
        policy bucket and are never retrievable by the agent."""
        self.assertIn(
            "reference-architectures/", self.prefixes,
            "policies/reference-architectures/ is uploaded by "
            "sync-policies.sh but is not a KB data source, so it is never "
            "indexed. Found prefixes: %s" % sorted(self.prefixes),
        )

    def test_within_bedrock_data_source_quota(self):
        """The ceiling. Non-negotiable and invisible to `cdk synth`.

        A template with six data sources synthesizes cleanly and then fails
        to deploy, rolling back the stack that owns the AOSS collection and
        the live agent alias. This assertion is the only local check that
        can catch it."""
        sources = [
            r for r in self.template.get("Resources", {}).values()
            if r.get("Type") == DATA_SOURCE_TYPE
        ]
        self.assertLessEqual(
            len(sources), MAX_DATA_SOURCES_PER_KB,
            "%d data sources exceeds the hard Bedrock limit of %d per "
            "knowledge base (quota L-679D8304, not adjustable). This "
            "template will fail at CreateDataSource and roll back "
            "ForgeKnowledgeBase. Free a slot instead: put several policy "
            "directories under one shared S3 parent prefix, or add a second "
            "knowledge base."
            % (len(sources), MAX_DATA_SOURCES_PER_KB),
        )

    def test_unindexed_policy_directories_are_exactly_the_known_set(self):
        """The contract (#133), bounded by the quota.

        Every top-level policies/ directory is uploaded by
        sync-policies.sh, but only indexed prefixes are retrievable. With
        the 5 slots full, three directories are knowingly unindexed. This
        test fails in BOTH directions:

        - a NEW unindexed directory appears -> someone added policy docs
          that will never be retrieved, and must decide what to do about it
        - a known one gets indexed -> update KNOWN_UNINDEXED, and confirm
          a slot was genuinely freed

        so the gap can never grow silently, which is the whole point of a
        contract test when the contract cannot be fully satisfied yet."""
        if not os.path.isdir(POLICIES_DIR):
            self.skipTest("policies/ not found at %s" % POLICIES_DIR)
        on_disk = sorted(
            "%s/" % name
            for name in os.listdir(POLICIES_DIR)
            if os.path.isdir(os.path.join(POLICIES_DIR, name))
        )
        self.assertTrue(on_disk, "expected policy directories on disk")
        unindexed = sorted(d for d in on_disk if d not in self.prefixes)
        self.assertEqual(
            unindexed, sorted(KNOWN_UNINDEXED),
            "the set of unindexed policy directories changed.\n"
            "  unindexed now: %s\n"
            "  known/accepted: %s\n"
            "Anything new here is uploaded by sync-policies.sh and will "
            "never be retrieved by the agent. The 5-source quota "
            "(L-679D8304) is full, so indexing it needs a freed slot, not "
            "another data source."
            % (unindexed, sorted(KNOWN_UNINDEXED)),
        )

    def test_existing_prefixes_still_indexed(self):
        """Control: the four original prefixes must keep working, so a fix
        cannot trade one missing source for another."""
        for prefix in (
            "validated-services/",
            "compliance-frameworks/",
            "approved-services/",
            "pricing-and-discounts.md",
        ):
            self.assertIn(prefix, self.prefixes, "%s stopped being indexed" % prefix)

    def test_data_sources_retain_vectors(self):
        """Control on the existing deletion policy: PACE rewrites
        validated-services in place, so RETAIN must survive any change to
        this loop."""
        for lid, res in self.template.get("Resources", {}).items():
            if res.get("Type") != DATA_SOURCE_TYPE:
                continue
            self.assertEqual(
                res.get("Properties", {}).get("DataDeletionPolicy"), "RETAIN",
                "%s should keep DataDeletionPolicy=RETAIN" % lid,
            )


if __name__ == "__main__":
    unittest.main()
