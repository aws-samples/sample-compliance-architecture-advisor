"""Helpers for asserting on synthesized CloudFormation templates.

Stdlib unittest, no pytest dependency — matches the convention in
backend/architect/*/test_*.py (see #100).

These read the JSON that `cdk synth` already writes to infra/cdk.out/,
so a test is a plain assertion over a dict. That makes infra defects
observable locally: `cdk synth` alone stays green through a too-broad
IAM policy, but an assertion over the resulting template does not.

Prerequisite — the template must exist:

    source .venv/bin/activate
    cd infra && cdk synth --context config=sandbox

Run tests from the infra/ directory:

    cd infra && python3 -m unittest discover -s tests -v

The config matters: synth the config whose target account your local
credentials are for. Synthing a config that points at a different
account fails a VPC context lookup with "Could not assume role in target
account" — an environment mismatch, not a code defect. A missing
template is reported as a skip rather than a failure so the two stay
distinguishable.
"""
import json
import os
import unittest

CDK_OUT = os.path.join(os.path.dirname(os.path.dirname(os.path.abspath(__file__))), "cdk.out")


def load_template(stack_name):
    """Return the synthesized template for a stack as a dict.

    Raises unittest.SkipTest if it has not been synthed, so a missing
    artifact is reported as a skip (actionable) rather than a failure
    (indistinguishable from a real defect).
    """
    path = os.path.join(CDK_OUT, "%s.template.json" % stack_name)
    if not os.path.isfile(path):
        raise unittest.SkipTest(
            "%s not synthed. Run: cd infra && cdk synth %s --context config=sandbox"
            % (os.path.basename(path), stack_name)
        )
    with open(path) as fh:
        return json.load(fh)


def resources_of_type(template, cfn_type):
    """All resources of a CloudFormation type, as {logical_id: resource}."""
    return {
        lid: r
        for lid, r in template.get("Resources", {}).items()
        if r.get("Type") == cfn_type
    }


def iam_statements(template):
    """Every IAM policy statement in the template.

    Yields (logical_id, statement) across both AWS::IAM::Policy and
    inline Policies on AWS::IAM::Role, which is where over-broad grants
    hide.
    """
    for lid, res in template.get("Resources", {}).items():
        rtype = res.get("Type")
        props = res.get("Properties", {})
        if rtype == "AWS::IAM::Policy":
            doc = props.get("PolicyDocument", {})
            for st in doc.get("Statement", []):
                yield lid, st
        elif rtype == "AWS::IAM::Role":
            for pol in props.get("Policies", []) or []:
                for st in pol.get("PolicyDocument", {}).get("Statement", []):
                    yield lid, st


def as_list(value):
    """CloudFormation allows scalar-or-list in many positions."""
    if value is None:
        return []
    return value if isinstance(value, list) else [value]


def statement_actions(statement):
    """The Action of a statement as a list."""
    return as_list(statement.get("Action"))


def role_statements(template):
    """Every IAM statement that applies to each role, by role logical ID.

    Collects the role's inline Policies and each AWS::IAM::Policy that
    attaches to it by Ref, which is where CDK puts grant() statements. A
    test that reads only one of the two misses half of a role's access.
    """
    resources = template.get("Resources", {})
    out = {
        lid: []
        for lid, res in resources.items()
        if res.get("Type") == "AWS::IAM::Role"
    }
    for lid in out:
        props = resources[lid].get("Properties", {})
        for pol in props.get("Policies", []) or []:
            out[lid].extend(
                as_list(pol.get("PolicyDocument", {}).get("Statement"))
            )
    for res in resources.values():
        if res.get("Type") != "AWS::IAM::Policy":
            continue
        props = res.get("Properties", {})
        statements = as_list(props.get("PolicyDocument", {}).get("Statement"))
        for ref in props.get("Roles", []) or []:
            if isinstance(ref, dict) and ref.get("Ref") in out:
                out[ref["Ref"]].extend(statements)
    return out


def flatten_resource_arns(statement):
    """Resource ARNs of a statement as flat strings.

    Intrinsics (Fn::Sub, Fn::GetAtt, Ref, Fn::Join) are rendered to a
    readable approximation so a test can substring-match on them. This
    is lossy on purpose: the goal is asserting on scope (does it say
    `*`), not reconstructing the resolved ARN.
    """
    out = []
    for r in as_list(statement.get("Resource")):
        if isinstance(r, str):
            out.append(r)
        elif isinstance(r, dict):
            if "Fn::Sub" in r:
                sub = r["Fn::Sub"]
                out.append(sub if isinstance(sub, str) else str(sub[0]))
            elif "Fn::Join" in r:
                sep, parts = r["Fn::Join"]
                out.append(sep.join(p if isinstance(p, str) else "<ref>" for p in parts))
            elif "Fn::GetAtt" in r:
                out.append("<GetAtt:%s>" % ".".join(as_list(r["Fn::GetAtt"])))
            elif "Ref" in r:
                out.append("<Ref:%s>" % r["Ref"])
            else:
                out.append(str(r))
    return out


class TemplateTestCase(unittest.TestCase):
    """Base class carrying the stack name and its loaded template.

    Subclass and set `stack`:

        class TestPaceIam(TemplateTestCase):
            stack = "ForgePaceAPI"

            def test_something(self):
                for lid, st in iam_statements(self.template):
                    ...
    """

    stack = None

    @classmethod
    def setUpClass(cls):
        if cls.stack is None:
            raise unittest.SkipTest("%s did not set `stack`" % cls.__name__)
        cls.template = load_template(cls.stack)
