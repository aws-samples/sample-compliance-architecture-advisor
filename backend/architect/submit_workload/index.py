import json
import os
import uuid
import time
import logging
import boto3

import idempotency

logger = logging.getLogger()
logger.setLevel(logging.INFO)

dynamodb = boto3.resource("dynamodb")
table = dynamodb.Table(os.environ["REQUESTS_TABLE"])
lambda_client = boto3.client("lambda")

PROCESS_FN = os.environ["PROCESS_FN_NAME"]

ALLOWED_ORIGIN = os.environ.get("ALLOWED_ORIGIN", "")

HEADERS = {
    "Content-Type": "application/json",
    "Access-Control-Allow-Origin": ALLOWED_ORIGIN,
    "Access-Control-Allow-Methods": "POST,OPTIONS",
    "Access-Control-Allow-Headers": "Content-Type,Authorization",
}


MAX_DESCRIPTION_LEN = 10000
MAX_NAME_LEN = 200


def _error(status, msg):
    return {
        "statusCode": status,
        "headers": HEADERS,
        "body": json.dumps({"error": msg}),
    }


def handler(event, context):
    http = event.get("requestContext", {}).get("http", {})
    if http.get("method") == "OPTIONS":
        return {"statusCode": 200, "headers": HEADERS, "body": ""}

    # Deliberate 5xx->400 change (#137 D16): a malformed body used to escape as
    # an unhandled exception.
    try:
        body = json.loads(event.get("body", "{}"))
    except (json.JSONDecodeError, TypeError):
        return _error(400, "Request body must be valid JSON")
    workload_description = body.get("workloadDescription", "")
    customer_name = body.get("customerName", "")
    workload_name = body.get("workloadName", "")

    if not workload_description:
        return _error(400, "workloadDescription is required")
    if len(workload_description) > MAX_DESCRIPTION_LEN:
        return _error(
            400,
            f"workloadDescription exceeds {MAX_DESCRIPTION_LEN} "
            "characters",
        )
    if len(customer_name) > MAX_NAME_LEN:
        return _error(
            400,
            f"customerName exceeds {MAX_NAME_LEN} characters",
        )
    if len(workload_name) > MAX_NAME_LEN:
        return _error(
            400,
            f"workloadName exceeds {MAX_NAME_LEN} characters",
        )

    # ---- Idempotency claim (#137): after every non-throwing error return,
    # before any state-changing call (DESIGN D5). ----
    idem_user = idempotency.extract_user_id(event)
    explicit_key = idempotency.get_explicit_key(event)
    if explicit_key is not None and not idempotency.validate_explicit_key(explicit_key):
        return _error(400, "Idempotency-Key must be 1-128 chars of [A-Za-z0-9_-.]")

    claim_pk = None
    if idem_user is not None:
        canonical = idempotency.canonical_payload(
            workload_description, customer_name, workload_name,
        )
        payload_fp = idempotency.fingerprint(canonical)
        if explicit_key is not None:
            key, key_type, window = (
                explicit_key, "k", idempotency.EXPLICIT_WINDOW_SECONDS,
            )
        else:
            key, key_type, window = (
                idempotency.derive_key(idem_user, canonical), "h",
                idempotency.DERIVED_WINDOW_SECONDS,
            )
        claim_pk = idempotency.claim_pk(idem_user, key, key_type)

        request_id = str(uuid.uuid4())
        pending_body = json.dumps(
            {"requestId": request_id, "status": "PROCESSING"}
        )
        outcome = idempotency.try_claim(
            table, claim_pk, request_id, 202, pending_body, payload_fp, window,
        )
        if outcome == "duplicate":
            claim = idempotency.read_claim(table, claim_pk)
            if claim is None:
                # D11 absent / D16 read-failed: log + proceed fresh
                # (read_claim returns None for both; never a user-visible 500
                # for claim-infrastructure trouble).
                logger.warning(
                    "idempotency claim missing/unreadable after duplicate; "
                    "proceeding fresh"
                )
                claim_pk = None
            elif claim.get("responseBody"):
                if claim.get("payloadFingerprint") != payload_fp:
                    # L9: explicit-key reuse with a different payload.
                    return _error(
                        422, "Idempotency-Key reuse with different payload",
                    )
                idempotency.emit_suppression(key, claim.get("resultId", ""))
                replay_headers = dict(HEADERS)
                replay_headers["X-Idempotent-Replay"] = "true"
                return {
                    "statusCode": int(claim.get("statusCode", 202)),
                    "headers": replay_headers,
                    "body": claim["responseBody"],
                }
            else:
                # Row exists but body empty: malformed writer - never
                # fabricate a response (D11).
                logger.error("idempotency claim malformed; returning 500")
                return _error(500, "Internal error")
        if outcome == "error":
            # D16: fail open - dedupe is never an availability gate.
            claim_pk = None
    else:
        request_id = str(uuid.uuid4())
        if idem_user is None:
            logger.warning("idempotency skipped: caller identity unavailable")

    # ---- Pre-dispatch zone (L5): a throw here releases the claim, because no
    # state-changing call has been attempted yet. ----
    try:
        claims = event.get("requestContext", {}).get("authorizer", {}).get("jwt", {}).get("claims", {})
        requested_by = claims.get("cognito:username", claims.get("sub", "unknown"))
        created_at = int(time.time())
        request_item = {
            "PK": f"REQ#{request_id}",
            "SK": "METADATA",
            "GSI1PK": "REQ",
            "GSI1SK": f"META#{created_at}",
            "requestId": request_id,
            "customerName": customer_name,
            "workloadName": workload_name,
            "workloadDescription": workload_description,
            "status": "PROCESSING",
            "requestedBy": requested_by,
            "createdAt": created_at,
        }
        invoke_payload = json.dumps({
            "requestId": request_id,
            "customerName": customer_name,
            "workloadName": workload_name,
            "workloadDescription": workload_description,
        })
    except Exception:
        if claim_pk is not None:
            idempotency.release(table, claim_pk)
        raise  # preserve today's unhandled-5xx behavior (L5)

    # ---- Issued zone (L5): from the first attempted state-changing call on,
    # a throw must NOT release (the call may have taken effect server-side).
    # The claim stays PENDING; the 90s stale leg bounds recovery. Exceptions
    # propagate exactly as they do today. ----
    table.put_item(Item=request_item)

    # Invoke processing Lambda asynchronously
    lambda_client.invoke(
        FunctionName=PROCESS_FN,
        InvocationType="Event",  # async
        Payload=invoke_payload,
    )

    if claim_pk is not None:
        idempotency.confirm(table, claim_pk)

    body = json.dumps({"requestId": request_id, "status": "PROCESSING"})
    return {"statusCode": 202, "headers": HEADERS, "body": body}
