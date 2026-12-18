"""Regression tests for ArchitectIQ without the optional Knowledge Base.

The shipped sandbox sets features.knowledge_base=false. CDK then supplies
PLACEHOLDER agent identifiers, so process_workload must call the configured
Bedrock model directly instead of invoking a nonexistent Agent.
"""
import importlib
import os
import sys
import types
import unittest
from pathlib import Path
from unittest import mock


class _Agent:
    def __init__(self):
        self.calls = []

    def invoke_agent(self, **kwargs):
        self.calls.append(kwargs)
        return {"completion": [
            {"chunk": {"bytes": b"agent "}},
            {"chunk": {"bytes": b"result"}},
        ]}


class _Runtime:
    def __init__(self):
        self.calls = []

    def converse(self, **kwargs):
        self.calls.append(kwargs)
        return {"output": {"message": {"content": [
            {"text": "direct "}, {"text": "draft"},
        ]}}}


_AGENT = _Agent()
_RUNTIME = _Runtime()


def _load():
    class _Resource:
        def Table(self, _name):
            return mock.MagicMock()

    def client(name, *args, **kwargs):
        if name == "bedrock-agent-runtime":
            return _AGENT
        if name == "bedrock-runtime":
            return _RUNTIME
        return mock.MagicMock()

    fake = types.ModuleType("boto3")
    fake.resource = lambda *args, **kwargs: _Resource()
    fake.client = client
    fake.Session = lambda *args, **kwargs: mock.MagicMock()
    sys.modules["boto3"] = fake

    os.environ["REQUESTS_TABLE"] = "test-table"
    os.environ["AGENT_ID"] = "PLACEHOLDER"
    os.environ["AGENT_ALIAS_ID"] = "PLACEHOLDER"
    os.environ["MODEL_ID"] = "us.anthropic.claude-sonnet-4-6"
    os.environ["POLICY_BUCKET"] = ""
    os.environ["GUARDRAIL_ENABLED"] = "false"
    os.environ["PRICING_SOURCE"] = "static"
    sys.modules.pop("index", None)
    return importlib.import_module("index")


class UngroundedFallbackTest(unittest.TestCase):
    def setUp(self):
        _AGENT.calls.clear()
        _RUNTIME.calls.clear()
        self.idx = _load()

    def test_placeholder_agent_uses_converse(self):
        self.assertEqual(self.idx._invoke_architecture("prompt"), "direct draft")
        self.assertEqual(_AGENT.calls, [])
        self.assertEqual(len(_RUNTIME.calls), 1)
        call = _RUNTIME.calls[0]
        self.assertEqual(call["modelId"], "us.anthropic.claude-sonnet-4-6")
        self.assertEqual(call["messages"][0]["content"][0]["text"], "prompt")

    def test_real_agent_uses_invoke_agent(self):
        self.idx.AGENT_ID = "agent-1"
        self.idx.AGENT_ALIAS_ID = "alias-1"
        self.assertEqual(self.idx._invoke_architecture("prompt"), "agent result")
        self.assertEqual(_RUNTIME.calls, [])
        self.assertEqual(len(_AGENT.calls), 1)

    def test_missing_model_id_fails_closed(self):
        self.idx.MODEL_ID = ""
        with self.assertRaisesRegex(ValueError, "MODEL_ID is required"):
            self.idx._invoke_architecture("prompt")
        self.assertEqual(_AGENT.calls, [])
        self.assertEqual(_RUNTIME.calls, [])

    def test_ungrounded_prompt_requires_unverified_claims(self):
        self.idx.AGENT_ID = "PLACEHOLDER"
        self.idx.AGENT_ALIAS_ID = "PLACEHOLDER"
        # The conditional block is assembled inside handler. Pin its required
        # safety language by reading the source rather than invoking AWS/DDB.
        source = Path(self.idx.__file__).read_text(encoding="utf-8")
        self.assertIn("no Knowledge Base", source)
        self.assertIn("Mark every policy, compliance, export-control", source)
        self.assertIn("Do not cite or invent a policy document", source)


if __name__ == "__main__":
    unittest.main()
