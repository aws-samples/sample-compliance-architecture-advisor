"""Stage throttling and access logging for the public HTTP APIs.

An HTTP API (API Gateway v2) cannot take a regional WAF web ACL, and the
CloudFront distribution needs the execute-api endpoint as its origin, so the
endpoint stays reachable directly and bypasses the CloudFront WAF. Stage level
throttling is the compensating control. It caps the request rate the API
accepts no matter how the request arrived.

Throttling is aggregate for the stage (or route), not per client IP. It limits
the cost and load a flood can cause. It does not stop one client from using the
whole allowance. Tune the numbers to the expected traffic of the deployment.

Config (all optional), read from the deployment yaml:

    api:
      throttling:
        rate_limit: 100              # steady requests per second, whole stage
        burst_limit: 200             # burst capacity, whole stage
        auth_login_rate_limit: 5     # /auth/login only (ArchitectIQ API)
        auth_login_burst_limit: 10
      access_logging:
        enabled: true                # CloudWatch access logs for the stage
        retention_days: 90
"""
import json
from typing import Optional

from aws_cdk import (
    aws_apigatewayv2 as apigw,
    aws_logs as logs,
    RemovalPolicy,
)
from constructs import Construct

from ..shared import is_prod_config

DEFAULT_RATE_LIMIT = 100
DEFAULT_BURST_LIMIT = 200
DEFAULT_LOGIN_RATE_LIMIT = 5
DEFAULT_LOGIN_BURST_LIMIT = 10
DEFAULT_LOG_RETENTION_DAYS = 90

# CloudWatch Logs accepts a fixed set of retention values.
_RETENTION = {
    1: logs.RetentionDays.ONE_DAY,
    3: logs.RetentionDays.THREE_DAYS,
    5: logs.RetentionDays.FIVE_DAYS,
    7: logs.RetentionDays.ONE_WEEK,
    14: logs.RetentionDays.TWO_WEEKS,
    30: logs.RetentionDays.ONE_MONTH,
    60: logs.RetentionDays.TWO_MONTHS,
    90: logs.RetentionDays.THREE_MONTHS,
    120: logs.RetentionDays.FOUR_MONTHS,
    150: logs.RetentionDays.FIVE_MONTHS,
    180: logs.RetentionDays.SIX_MONTHS,
    365: logs.RetentionDays.ONE_YEAR,
    400: logs.RetentionDays.THIRTEEN_MONTHS,
    545: logs.RetentionDays.EIGHTEEN_MONTHS,
    731: logs.RetentionDays.TWO_YEARS,
    1096: logs.RetentionDays.THREE_YEARS,
    1827: logs.RetentionDays.FIVE_YEARS,
    2192: logs.RetentionDays.SIX_YEARS,
    2557: logs.RetentionDays.SEVEN_YEARS,
    2922: logs.RetentionDays.EIGHT_YEARS,
    3288: logs.RetentionDays.NINE_YEARS,
    3653: logs.RetentionDays.TEN_YEARS,
}

# One JSON object per request. No headers, query strings or bodies, so no
# tokens or credentials reach the log.
ACCESS_LOG_FORMAT = json.dumps({
    "requestId": "$context.requestId",
    "ip": "$context.identity.sourceIp",
    "requestTime": "$context.requestTime",
    "httpMethod": "$context.httpMethod",
    "routeKey": "$context.routeKey",
    "status": "$context.status",
    "protocol": "$context.protocol",
    "responseLength": "$context.responseLength",
    "integrationError": "$context.integrationErrorMessage",
    "authorizerError": "$context.authorizer.error",
})


def _positive_int(value, name):
    if isinstance(value, bool) or not isinstance(value, int) or value < 1:
        raise ValueError(f"api.{name} must be a positive integer, got {value!r}")
    return value


def harden_http_api(
    scope: Construct,
    api: apigw.HttpApi,
    config: dict,
    *,
    throttled_routes: Optional[dict] = None,
):
    """Apply default stage throttling and access logging to `api`.

    `throttled_routes` maps a route key such as "POST /auth/login" to a
    (rate_limit, burst_limit) default for that route. A route throttle is
    capped by the stage throttle, so it only ever tightens the limit.

    Returns the access log group, or None when access logging is off.
    """
    api_cfg = config.get("api", {}) or {}
    throttle_cfg = api_cfg.get("throttling", {}) or {}
    log_cfg = api_cfg.get("access_logging", {}) or {}

    rate = _positive_int(
        throttle_cfg.get("rate_limit", DEFAULT_RATE_LIMIT),
        "throttling.rate_limit",
    )
    burst = _positive_int(
        throttle_cfg.get("burst_limit", DEFAULT_BURST_LIMIT),
        "throttling.burst_limit",
    )

    stage = api.default_stage
    if stage is None:
        raise ValueError("HttpApi must keep its default stage to be throttled")
    cfn_stage = stage.node.default_child

    cfn_stage.default_route_settings = apigw.CfnStage.RouteSettingsProperty(
        throttling_rate_limit=rate,
        throttling_burst_limit=burst,
    )

    route_settings = {}
    for route_key, (default_rate, default_burst) in (
        throttled_routes or {}
    ).items():
        if route_key == "POST /auth/login":
            r = throttle_cfg.get("auth_login_rate_limit", default_rate)
            b = throttle_cfg.get("auth_login_burst_limit", default_burst)
            r = _positive_int(r, "throttling.auth_login_rate_limit")
            b = _positive_int(b, "throttling.auth_login_burst_limit")
        else:
            r, b = default_rate, default_burst
        route_settings[route_key] = {
            "ThrottlingRateLimit": min(r, rate),
            "ThrottlingBurstLimit": min(b, burst),
        }
    if route_settings:
        cfn_stage.route_settings = route_settings

    # Access logging is on by default. It costs CloudWatch Logs ingestion and
    # storage only, which is small for the JSON line above. Set
    # api.access_logging.enabled: false to turn it off.
    if not log_cfg.get("enabled", True):
        return None

    retention_days = log_cfg.get("retention_days", DEFAULT_LOG_RETENTION_DAYS)
    if retention_days not in _RETENTION:
        raise ValueError(
            "api.access_logging.retention_days must be a CloudWatch Logs "
            f"retention value, got {retention_days!r}"
        )

    log_group = logs.LogGroup(
        scope, "AccessLogs",
        retention=_RETENTION[retention_days],
        removal_policy=(
            RemovalPolicy.RETAIN if is_prod_config(config)
            else RemovalPolicy.DESTROY
        ),
    )
    cfn_stage.access_log_settings = apigw.CfnStage.AccessLogSettingsProperty(
        destination_arn=log_group.log_group_arn,
        format=ACCESS_LOG_FORMAT,
    )
    return log_group
