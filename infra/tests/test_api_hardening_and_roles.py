"""PCSR F12 / F13 / F7 regression: API throttling, access logs, per-function
PACE roles, and no wildcard CORS in the default config.

Asserts over the SYNTHESIZED templates, like test_kb_data_sources.py.

Prerequisite (the templates must exist):

    cd infra && cdk synth --context config=sandbox

Run (set FORGE_CDK_OUT to use a different cdk --output directory):

    cd infra && python3 -m unittest tests.test_api_hardening_and_roles -v
"""
import json
import os
import unittest

HERE = os.path.dirname(os.path.abspath(__file__))
INFRA_DIR = os.path.dirname(HERE)
CDK_OUT = os.environ.get("FORGE_CDK_OUT", os.path.join(INFRA_DIR, "cdk.out"))


def load(stack):
    path = os.path.join(CDK_OUT, f"{stack}.template.json")
    if not os.path.exists(path):
        raise unittest.SkipTest(f"{path} missing; run cdk synth first")
    with open(path) as fh:
        return json.load(fh)["Resources"]


def of_type(resources, rtype):
    return {k: v for k, v in resources.items() if v["Type"] == rtype}


def role_actions(role):
    actions = set()
    for pol in role["Properties"].get("Policies", []):
        for stmt in pol["PolicyDocument"]["Statement"]:
            acts = stmt["Action"]
            actions.update([acts] if isinstance(acts, str) else acts)
    return actions


class HttpApiHardening(unittest.TestCase):
    def test_both_apis_have_default_throttle_and_access_logs(self):
        for stack in ("ForgePaceAPI", "ForgeArchitectAPI"):
            stages = of_type(load(stack), "AWS::ApiGatewayV2::Stage")
            self.assertEqual(len(stages), 1, stack)
            props = next(iter(stages.values()))["Properties"]
            drs = props["DefaultRouteSettings"]
            self.assertGreater(drs["ThrottlingRateLimit"], 0, stack)
            self.assertGreater(drs["ThrottlingBurstLimit"], 0, stack)
            self.assertIn("DestinationArn", props["AccessLogSettings"], stack)
            groups = of_type(load(stack), "AWS::Logs::LogGroup")
            self.assertTrue(
                all("RetentionInDays" in g["Properties"] for g in groups.values()),
                stack,
            )

    def test_auth_login_has_stricter_route_throttle(self):
        res = load("ForgeArchitectAPI")
        props = next(iter(of_type(res, "AWS::ApiGatewayV2::Stage").values()))["Properties"]
        login = props["RouteSettings"]["POST /auth/login"]
        stage = props["DefaultRouteSettings"]
        self.assertLess(login["ThrottlingRateLimit"], stage["ThrottlingRateLimit"])
        self.assertLessEqual(login["ThrottlingBurstLimit"], stage["ThrottlingBurstLimit"])

    def test_no_wildcard_cors_in_default_config(self):
        for stack in ("ForgePaceAPI", "ForgeArchitectAPI"):
            for api in of_type(load(stack), "AWS::ApiGatewayV2::Api").values():
                cors = api["Properties"].get("CorsConfiguration")
                if cors:
                    self.assertNotIn("*", cors.get("AllowOrigins", []), stack)


class PaceRoles(unittest.TestCase):
    def setUp(self):
        self.res = load("ForgePaceAPI")
        self.roles = of_type(self.res, "AWS::IAM::Role")

    def by_function(self):
        out = {}
        for k, fn in of_type(self.res, "AWS::Lambda::Function").items():
            name = fn["Properties"].get("FunctionName", k)
            role_ref = fn["Properties"]["Role"]["Fn::GetAtt"][0]
            out[name] = role_actions(self.roles[role_ref])
        return out

    def test_unauthenticated_functions_have_no_data_access(self):
        funcs = self.by_function()
        self.assertEqual(funcs["Forge-Pace-Health"], set())
        self.assertEqual(funcs["Forge-Pace-Config"], set())

    def test_delete_item_only_on_delete_evaluation(self):
        for name, acts in self.by_function().items():
            if name == "Forge-Pace-DeleteEvaluation":
                self.assertIn("dynamodb:DeleteItem", acts)
            else:
                self.assertNotIn("dynamodb:DeleteItem", acts, name)

    def test_unused_broad_actions_are_gone(self):
        for name, acts in self.by_function().items():
            for bad in ("dynamodb:Scan", "s3:DeleteObject", "s3:ListBucket"):
                self.assertNotIn(bad, acts, name)

    def test_read_only_functions_cannot_write(self):
        funcs = self.by_function()
        writes = {"dynamodb:PutItem", "dynamodb:UpdateItem", "s3:PutObject"}
        for name in (
            "ListPolicies", "Frameworks", "GetEvalStatus", "GetEvalResults",
            "GetEvalReview", "GetAuditTrail", "ListEvaluations", "ListAudit",
            "EvalStats",
        ):
            self.assertFalse(funcs[f"Forge-Pace-{name}"] & writes, name)

    def test_only_approval_worker_publishes_and_only_start_eval_invokes_worker(self):
        funcs = self.by_function()
        publishers = {n for n, a in funcs.items() if "s3:PutObject" in a}
        self.assertEqual(
            publishers,
            {"Forge-Pace-ProcessApproval", "Forge-Pace-PresignedUrl"},
        )
        invokers = {n for n, a in funcs.items() if "lambda:InvokeFunction" in a}
        self.assertEqual(
            invokers,
            {"Forge-Pace-StartEvaluation", "Forge-Pace-ApproveEvaluation"},
        )


if __name__ == "__main__":
    unittest.main()
