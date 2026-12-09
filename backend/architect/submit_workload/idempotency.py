"""Idempotency claim helper for submit_workload (#137).

Implements the frozen DESIGN-137-IDEMPOTENCY contract for the S2 site:
derived/explicit keys, claim rows in the shared table, replay of the stored
response, staleness re-claim, and the duplicate-suppression log event.

Per-directory copy (backend/architect has no shared-library mechanism).
Keep this module aligned with the architecture design rather than with other
copies.
"""
import hashlib
import json
import logging
import re
import time

logger = logging.getLogger()

SITE = "submit-workload"

# Locked structure, tunable values (DESIGN §3).
DERIVED_WINDOW_SECONDS = 900
EXPLICIT_WINDOW_SECONDS = 86400
STALE_SECONDS = 90  # 3x the 30s dispatcher timeout (compute.py:176)
FINGERPRINT_HEX_CHARS = 12

_KEY_RE = re.compile(r"^[A-Za-z0-9_\-\.]{1,128}$")
_SANITIZE_RE = re.compile(r"[^A-Za-z0-9_\-\.]")


def extract_user_id(event):
    """Resolve the caller identity from BOTH authorizer event shapes.

    HTTP API v2 puts JWT claims at requestContext.authorizer.jwt.claims;
    the private partition's REST API v1 (CognitoUserPoolsAuthorizer,
    api.py::_create_private_api) puts them at requestContext.authorizer.claims.
    Reading only the v2 shape would silently disable dedupe on the private
    partition (DESIGN D3b). Mirrors PACE's lib/auth-claims.ts.
    """
    authorizer = event.get("requestContext", {}).get("authorizer", {}) or {}
    claims = authorizer.get("jwt", {}).get("claims") or authorizer.get("claims") or {}
    user_id = claims.get("cognito:username") or claims.get("sub") or ""
    # 'unknown' is submit_workload's legacy sentinel; never key claims under it
    # (that would share one claim slot across every unidentified caller).
    if user_id in ("", "unknown"):
        return None
    return user_id


def validate_explicit_key(key):
    """True when a client-supplied Idempotency-Key is well-formed (D2)."""
    return bool(_KEY_RE.match(key))


def get_explicit_key(event):
    """Read the Idempotency-Key header (both casings; empty = absent, D1)."""
    headers = event.get("headers") or {}
    key = headers.get("idempotency-key") or headers.get("Idempotency-Key") or ""
    return key or None


def canonical_payload(workload_description, customer_name, workload_name):
    """The D4 canonical payload for S2: pinned field list, sorted keys."""
    return json.dumps(
        {
            "customerName": customer_name,
            "workloadDescription": workload_description,
            "workloadName": workload_name,
        },
        sort_keys=True,
        separators=(",", ":"),
    )


def fingerprint(canonical):
    """sha256 hex of the canonical payload (L9 gate input, pinned)."""
    return hashlib.sha256(canonical.encode("utf-8")).hexdigest()


def derive_key(user_id, canonical):
    """The L1 derived key: sha256 over newline-joined site/user/payload, hex."""
    joined = "\n".join([SITE, user_id, canonical])
    return hashlib.sha256(joined.encode("utf-8")).hexdigest()


def claim_pk(user_id, key, key_type):
    """D3: IDEMP#<site>#<kt>#<userId>#<key>. kt: h=derived, k=explicit."""
    return f"IDEMP#{SITE}#{key_type}#{user_id}#{key}"


def _sanitize_for_log(value):
    """Charset-clamp any id before logging (D15 log-injection guard)."""
    return _SANITIZE_RE.sub("_", str(value))[:64]


def emit_suppression(key, replayed_id):
    """The L7/D15 duplicate-suppression event: one JSON line, fingerprint only."""
    key_fp = hashlib.sha256(key.encode("utf-8")).hexdigest()[:FINGERPRINT_HEX_CHARS]
    logger.info(json.dumps({
        "event": "idempotency.duplicate_suppressed",
        "site": SITE,
        "keyFingerprint": key_fp,
        "replayedId": _sanitize_for_log(replayed_id),
    }))


def try_claim(table, pk, result_id, status_code, response_body,
              payload_fp, window_seconds, now=None):
    """Attempt the conditional claim (D7). Returns 'claimed' | 'duplicate' | 'error'.

    error = claim infrastructure failed -> caller FAILS OPEN (D16): dedupe is a
    cost optimization, never an availability gate.
    """
    now = int(now if now is not None else time.time())
    try:
        table.put_item(
            Item={
                "PK": pk,
                "SK": "CLAIM",
                "site": SITE,
                "createdAt": now,
                "expiresAt": now + window_seconds,
                "state": "PENDING",
                "resultId": result_id,
                "statusCode": status_code,
                "responseBody": response_body,
                "payloadFingerprint": payload_fp,
            },
            ConditionExpression=(
                "attribute_not_exists(PK) OR expiresAt < :now "
                "OR (#st = :pending AND createdAt < :stale)"
            ),
            ExpressionAttributeNames={"#st": "state"},
            ExpressionAttributeValues={
                ":now": now,
                ":pending": "PENDING",
                ":stale": now - STALE_SECONDS,
            },
        )
        return "claimed"
    except Exception as e:  # noqa: BLE001 - boto3 surfaces typed ClientErrors
        code = getattr(e, "response", {}).get("Error", {}).get("Code", "")
        if code == "ConditionalCheckFailedException":
            return "duplicate"
        logger.warning("idempotency claim failed open", extra={"error": str(e)})
        return "error"


def read_claim(table, pk):
    """Strongly-consistent read of an existing claim (D11)."""
    try:
        resp = table.get_item(Key={"PK": pk, "SK": "CLAIM"}, ConsistentRead=True)
        return resp.get("Item")
    except Exception as e:  # noqa: BLE001
        logger.warning("idempotency claim read failed open", extra={"error": str(e)})
        return None


def confirm(table, pk):
    """Mark the claim CONFIRMED after the site's last state-changing call (D5)."""
    try:
        table.update_item(
            Key={"PK": pk, "SK": "CLAIM"},
            UpdateExpression="SET #st = :confirmed",
            ExpressionAttributeNames={"#st": "state"},
            ExpressionAttributeValues={":confirmed": "CONFIRMED"},
        )
    except Exception as e:  # noqa: BLE001 - confirm failure leaves PENDING; stale leg bounds it
        logger.warning("idempotency confirm failed", extra={"error": str(e)})


def release(table, pk):
    """L5 release: expiresAt=0 via UpdateItem (never delete). Warn on failure,
    never mask the caller's original exception."""
    try:
        table.update_item(
            Key={"PK": pk, "SK": "CLAIM"},
            UpdateExpression="SET expiresAt = :zero",
            ExpressionAttributeValues={":zero": 0},
        )
    except Exception as e:  # noqa: BLE001
        logger.warning("idempotency release failed", extra={"error": str(e)})
