import base64
import json
import logging
import os

import boto3

logger = logging.getLogger()
logger.setLevel(logging.INFO)

cognito = boto3.client("cognito-idp")
USER_POOL_ID = os.environ["USER_POOL_ID"]
CLIENT_ID = os.environ["CLIENT_ID"]
ALLOWED_ORIGIN = os.environ.get("ALLOWED_ORIGIN", "")

HEADERS = {
    "Content-Type": "application/json",
    "Access-Control-Allow-Origin": ALLOWED_ORIGIN,
    "Access-Control-Allow-Methods": "POST,OPTIONS",
    "Access-Control-Allow-Headers": "Content-Type,Authorization",
}


def _parse_group_map(raw):
    pairs = {}
    for entry in (raw or "").split(","):
        entry = entry.strip()
        if not entry or ":" not in entry:
            continue
        username, group = entry.split(":", 1)
        username = username.strip()
        group = group.strip()
        if username and group:
            pairs.setdefault(username, []).append(group)
    return pairs


EMAIL_GROUP_MAP = _parse_group_map(os.environ.get("EMAIL_GROUP_MAP", ""))


def _err(status, message):
    return {
        "statusCode": status,
        "headers": HEADERS,
        "body": json.dumps({"error": message}),
    }


def _current_groups(username):
    try:
        response = cognito.admin_list_groups_for_user(
            UserPoolId=USER_POOL_ID,
            Username=username,
            Limit=60,
        )
        return {group["GroupName"] for group in response.get("Groups", [])}
    except Exception as error:
        logger.error("Could not list Cognito groups: %s", error)
        return set()


def _seed_cognito_groups(username):
    target_groups = set(EMAIL_GROUP_MAP.get(username, []))
    if not target_groups:
        return

    for group in target_groups - _current_groups(username):
        try:
            cognito.admin_add_user_to_group(
                UserPoolId=USER_POOL_ID,
                Username=username,
                GroupName=group,
            )
        except Exception as error:
            logger.error("Could not assign a Cognito group: %s", error)
            raise RuntimeError("Could not synchronize access") from error


def _issue_tokens(username, password):
    response = cognito.admin_initiate_auth(
        UserPoolId=USER_POOL_ID,
        ClientId=CLIENT_ID,
        AuthFlow="ADMIN_USER_PASSWORD_AUTH",
        AuthParameters={"USERNAME": username, "PASSWORD": password},
    )
    return response.get("AuthenticationResult", {})


def _unverified_groups_from_token(id_token):
    """Return JWT groups for display only, never authorization."""
    try:
        payload = id_token.split(".")[1]
        payload += "=" * (-len(payload) % 4)
        claims = json.loads(base64.urlsafe_b64decode(payload))
        return list(claims.get("cognito:groups") or [])
    except Exception:
        return []


def _ok(authentication, username, groups):
    if not authentication.get("IdToken"):
        return _err(500, "Token issuance failed")
    return {
        "statusCode": 200,
        "headers": HEADERS,
        "body": json.dumps(
            {
                "idToken": authentication["IdToken"],
                "accessToken": authentication.get("AccessToken"),
                "refreshToken": authentication.get("RefreshToken"),
                "username": username,
                "groups": list(groups),
            }
        ),
    }


def handler(event, context):
    del context
    if event.get("requestContext", {}).get("http", {}).get("method") == "OPTIONS":
        return {"statusCode": 200, "headers": HEADERS, "body": ""}

    try:
        body = json.loads(event.get("body", "{}"))
    except (json.JSONDecodeError, TypeError):
        return _err(400, "Request body must be valid JSON")

    username = body.get("username", "").strip()
    password = body.get("password", "")
    if not username or not password:
        return _err(400, "Username and password required")

    try:
        # Authenticate first. Groups are only seeded for a user whose
        # password was accepted, then tokens are reissued so the ID token
        # carries the new groups.
        authentication = _issue_tokens(username, password)
        if EMAIL_GROUP_MAP.get(username) and not set(
            EMAIL_GROUP_MAP[username]
        ) <= _current_groups(username):
            _seed_cognito_groups(username)
            authentication = _issue_tokens(username, password)
    except cognito.exceptions.NotAuthorizedException:
        return _err(401, "Invalid username or password")
    except cognito.exceptions.UserNotFoundException:
        return _err(401, "Invalid username or password")
    except Exception as error:
        logger.error("Cognito authentication failed: %s", error)
        return _err(500, "Authentication service unavailable")

    groups = _unverified_groups_from_token(authentication.get("IdToken", ""))
    return _ok(authentication, username, groups)
