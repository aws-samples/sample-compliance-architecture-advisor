import json
import os
import boto3
from decimal import Decimal

dynamodb = boto3.resource("dynamodb")
table = dynamodb.Table(os.environ["REQUESTS_TABLE"])

ALLOWED_ORIGIN = os.environ.get("ALLOWED_ORIGIN", "")
MAX_ITEMS = 100

# Groups allowed to enumerate every customer's requests.
ADMIN_GROUPS = {"forge-internal", "forge-pace-admin"}

HEADERS = {
    "Content-Type": "application/json",
    "Access-Control-Allow-Origin": ALLOWED_ORIGIN,
    "Access-Control-Allow-Methods": "GET,OPTIONS",
    "Access-Control-Allow-Headers": "Content-Type,Authorization",
}


def _caller(event):
    auth = event.get("requestContext", {}).get("authorizer", {})
    claims = auth.get("jwt", {}).get("claims", auth.get("claims", {})) or {}
    username = claims.get("cognito:username") or claims.get("sub") or ""
    raw = claims.get("cognito:groups", "")
    if isinstance(raw, str):
        groups = {g for g in raw.strip("[]").replace(" ", ",").split(",") if g}
    else:
        groups = set(raw or [])
    return username, groups


class DecimalEncoder(json.JSONEncoder):
    def default(self, o):
        if isinstance(o, Decimal):
            return int(o) if o == int(o) else float(o)
        return super().default(o)


def handler(event, context):
    http = event.get("requestContext", {}).get("http", {})
    if http.get("method") == "OPTIONS":
        return {
            "statusCode": 200, "headers": HEADERS, "body": "",
        }

    # RBAC (#117/#46): admins enumerate everyone's requests; a
    # non-admin caller only ever sees their own. Since FilterExpression
    # is applied after the page Limit, we paginate to exhaustion (or to
    # MAX_ITEMS of the caller's own items) rather than capping one page.
    username, groups = _caller(event)
    is_admin = bool(groups & ADMIN_GROUPS)

    query_kwargs = {
        "IndexName": "GSI1",
        "KeyConditionExpression": (
            "GSI1PK = :pk AND begins_with(GSI1SK, :sk)"
        ),
        "ExpressionAttributeValues": {
            ":pk": "REQ",
            ":sk": "META#",
        },
        "ProjectionExpression": (
            "requestId, #s, workloadDescription, "
            "createdAt, cfnStatus, requestedBy"
        ),
        "ExpressionAttributeNames": {"#s": "status"},
        "ScanIndexForward": False,
    }
    if not is_admin:
        query_kwargs["FilterExpression"] = "requestedBy = :rb"
        query_kwargs["ExpressionAttributeValues"][":rb"] = username

    items = []
    while True:
        result = table.query(**query_kwargs)
        items.extend(result.get("Items", []))
        if len(items) >= MAX_ITEMS:
            items = items[:MAX_ITEMS]
            break
        last_key = result.get("LastEvaluatedKey")
        if not last_key:
            break
        query_kwargs["ExclusiveStartKey"] = last_key

    return {
        "statusCode": 200,
        "headers": HEADERS,
        "body": json.dumps(
            {"requests": items}, cls=DecimalEncoder,
        ),
    }
