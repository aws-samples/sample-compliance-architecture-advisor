import json
import os
from decimal import Decimal
import boto3

dynamodb = boto3.resource("dynamodb")
table = dynamodb.Table(os.environ["REQUESTS_TABLE"])

ALLOWED_ORIGIN = os.environ.get("ALLOWED_ORIGIN", "")

# Groups that may read any request, not just their own.
ADMIN_GROUPS = {"forge-internal", "forge-pace-admin"}

HEADERS = {
    "Content-Type": "application/json",
    "Access-Control-Allow-Origin": ALLOWED_ORIGIN,
    "Access-Control-Allow-Methods": "GET,OPTIONS",
    "Access-Control-Allow-Headers": "Content-Type,Authorization",
}


class DecimalEncoder(json.JSONEncoder):
    """Serialize DynamoDB's Decimal numbers without losing precision.

    #102: this replaced a blanket `int(v) if hasattr(v, "as_integer_ratio")`
    coercion. That predicate is true for Decimal, float AND int, so every
    fractional value was truncated — monthlyCost Decimal('1234.56') was
    served to the UI as 1234. Integral values still serialize as int (5,
    not 5.0); only fractional ones become floats. Mirrors the encoder in
    list_requests/index.py.
    """

    def default(self, o):
        if isinstance(o, Decimal):
            return int(o) if o == int(o) else float(o)
        return super().default(o)


def _claims(event):
    auth = event.get("requestContext", {}).get("authorizer", {})
    return auth.get("jwt", {}).get("claims", auth.get("claims", {})) or {}


def _caller(event):
    """Return (username, groups) from the verified JWT claims. The API
    Gateway JWT authorizer already validated the token; we only read it."""
    claims = _claims(event)
    username = claims.get("cognito:username") or claims.get("sub") or ""
    raw = claims.get("cognito:groups", "")
    if isinstance(raw, str):
        groups = {g for g in raw.strip("[]").replace(" ", ",").split(",") if g}
    else:
        groups = set(raw or [])
    return username, groups


def handler(event, context):
    if event.get("requestContext", {}).get("http", {}).get("method") == "OPTIONS":
        return {"statusCode": 200, "headers": HEADERS, "body": ""}

    request_id = event.get("pathParameters", {}).get("requestId")
    if not request_id:
        return {
            "statusCode": 400,
            "headers": HEADERS,
            "body": json.dumps({"error": "requestId is required"}),
        }

    response = table.get_item(
        Key={"PK": f"REQ#{request_id}", "SK": "METADATA"},
    )
    item = response.get("Item")

    if not item:
        return {
            "statusCode": 404,
            "headers": HEADERS,
            "body": json.dumps({"error": "Request not found"}),
        }

    # IDOR guard (#117/#45): only the owner or an admin-group member may
    # read a request. Anyone else gets 404 (not 403) so we don't confirm
    # the request exists to a non-owner.
    username, groups = _caller(event)
    owner = item.get("requestedBy")
    if not owner or (owner != username and not (groups & ADMIN_GROUPS)):
        return {
            "statusCode": 404,
            "headers": HEADERS,
            "body": json.dumps({"error": "Request not found"}),
        }

    return {
        "statusCode": 200,
        "headers": HEADERS,
        "body": json.dumps(item, cls=DecimalEncoder),
    }
