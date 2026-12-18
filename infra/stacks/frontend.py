import aws_cdk as cdk
from aws_cdk import (
    aws_s3 as s3,
    aws_cloudfront as cloudfront,
    aws_cloudfront_origins as origins,
    aws_wafv2 as wafv2,
    CfnOutput,
    RemovalPolicy,
)
from constructs import Construct


class FrontendStack(cdk.Stack):
    """Forge frontend distribution.

    Single S3 bucket, three sub-prefixes:
      - pace-ui/ — internal compliance UI
      - architect-ui/ — customer architecture UI
      - landing/ — landing page linking to both

    CloudFront behaviors:
      /evaluate/*   → S3 pace-ui/      (SPA fallback to index.html)
      /architect/*  → S3 architect-ui/ (SPA fallback to index.html)
      /api/pace/*   → PACE HTTP API
      /api/architect/* → Architect HTTP API
      /auth/*       → Architect HTTP API (login Lambda lives there)
      default       → S3 landing/
    """

    def __init__(
        self, scope: Construct, id: str,
        api_url: str, config: dict,
        pace_api_url: str = "", **kwargs,
    ):
        super().__init__(scope, id, **kwargs)

        serve_method = config.get(
            "frontend", {},
        ).get("serve_method", "cloudfront")
        if serve_method != "cloudfront":
            raise ValueError(
                "The public FORGE sample supports only "
                "frontend.serve_method=cloudfront."
            )
        waf_cfg = config.get("waf", {})

        # CloudFront reads this bucket through OAI. Public access stays
        # blocked in every configuration.
        frontend_bucket = s3.Bucket(
            self, "FrontendBucket",
            removal_policy=RemovalPolicy.DESTROY,
            auto_delete_objects=True,
            block_public_access=s3.BlockPublicAccess.BLOCK_ALL,
            enforce_ssl=True,
        )

        CfnOutput(
            self, "FrontendBucketName",
            value=frontend_bucket.bucket_name,
        )
        CfnOutput(self, "ApiUrl", value=api_url or "")
        CfnOutput(self, "PaceApiUrl", value=pace_api_url or "")

        oai = cloudfront.OriginAccessIdentity(self, "OAI")
        frontend_bucket.grant_read(oai)

        web_acl_arn = None
        if waf_cfg.get("enabled", False):
            web_acl_arn = self._create_cloudfront_waf(waf_cfg)

        # SPA fallback function: /evaluate/* with no extension → index.html
        spa_fn = cloudfront.Function(
            self, "SpaRewriteFunction",
            code=cloudfront.FunctionCode.from_inline("""
function handler(event) {
  var req = event.request;
  var uri = req.uri;
  // /evaluate or /evaluate/ → /evaluate/index.html
  if (uri === '/evaluate' || uri === '/evaluate/') {
    req.uri = '/evaluate/index.html';
    return req;
  }
  if (uri === '/architect' || uri === '/architect/') {
    req.uri = '/architect/index.html';
    return req;
  }
  // /evaluate/foo (no extension) → /evaluate/index.html (SPA route)
  var prefixes = ['/evaluate/', '/architect/'];
  for (var i = 0; i < prefixes.length; i++) {
    var p = prefixes[i];
    if (uri.indexOf(p) === 0) {
      var rest = uri.substring(p.length);
      if (rest.indexOf('.') === -1) {
        req.uri = p + 'index.html';
        return req;
      }
    }
  }
  // Bare '/' → /landing/index.html
  if (uri === '/' || uri === '') {
    req.uri = '/landing/index.html';
  }
  return req;
}
"""),
        )

        # S3BucketOrigin.with_origin_access_identity replaces the
        # deprecated origins.S3Origin. We keep the existing OAI (rather
        # than migrating to OAC) so the bucket policy / grant_read above
        # stays valid — a drop-in swap with no resource churn.
        s3_origin = origins.S3BucketOrigin.with_origin_access_identity(
            frontend_bucket,
            origin_access_identity=oai,
        )

        # Strip the protocol so CloudFront origin uses just the host.
        # api_url comes in as "https://abc.execute-api.us-east-1.../"
        def host_from_url(url: str) -> str:
            if not url:
                return ""
            return url.replace("https://", "").replace("http://", "").rstrip("/")

        architect_host = host_from_url(api_url)
        pace_host = host_from_url(pace_api_url)

        cache_disabled = cloudfront.CachePolicy.CACHING_DISABLED
        all_viewer_except_host = (
            cloudfront.OriginRequestPolicy.ALL_VIEWER_EXCEPT_HOST_HEADER
        )

        additional_behaviors = {
            "/evaluate/*": cloudfront.BehaviorOptions(
                origin=s3_origin,
                viewer_protocol_policy=(
                    cloudfront.ViewerProtocolPolicy.REDIRECT_TO_HTTPS
                ),
                cache_policy=cloudfront.CachePolicy.CACHING_OPTIMIZED,
                function_associations=[
                    cloudfront.FunctionAssociation(
                        function=spa_fn,
                        event_type=(
                            cloudfront.FunctionEventType.VIEWER_REQUEST
                        ),
                    ),
                ],
            ),
            "/architect/*": cloudfront.BehaviorOptions(
                origin=s3_origin,
                viewer_protocol_policy=(
                    cloudfront.ViewerProtocolPolicy.REDIRECT_TO_HTTPS
                ),
                cache_policy=cloudfront.CachePolicy.CACHING_OPTIMIZED,
                function_associations=[
                    cloudfront.FunctionAssociation(
                        function=spa_fn,
                        event_type=(
                            cloudfront.FunctionEventType.VIEWER_REQUEST
                        ),
                    ),
                ],
            ),
        }

        if pace_host:
            additional_behaviors["/api/pace/*"] = cloudfront.BehaviorOptions(
                origin=origins.HttpOrigin(pace_host),
                viewer_protocol_policy=(
                    cloudfront.ViewerProtocolPolicy.REDIRECT_TO_HTTPS
                ),
                cache_policy=cache_disabled,
                origin_request_policy=all_viewer_except_host,
                allowed_methods=cloudfront.AllowedMethods.ALLOW_ALL,
            )

        if architect_host:
            architect_origin = origins.HttpOrigin(architect_host)
            additional_behaviors["/api/architect/*"] = (
                cloudfront.BehaviorOptions(
                    origin=architect_origin,
                    viewer_protocol_policy=(
                        cloudfront.ViewerProtocolPolicy.REDIRECT_TO_HTTPS
                    ),
                    cache_policy=cache_disabled,
                    origin_request_policy=all_viewer_except_host,
                    allowed_methods=cloudfront.AllowedMethods.ALLOW_ALL,
                )
            )
            additional_behaviors["/auth/*"] = cloudfront.BehaviorOptions(
                origin=architect_origin,
                viewer_protocol_policy=(
                    cloudfront.ViewerProtocolPolicy.REDIRECT_TO_HTTPS
                ),
                cache_policy=cache_disabled,
                origin_request_policy=all_viewer_except_host,
                allowed_methods=cloudfront.AllowedMethods.ALLOW_ALL,
            )

        distribution = cloudfront.Distribution(
            self, "Distribution",
            default_behavior=cloudfront.BehaviorOptions(
                origin=s3_origin,
                viewer_protocol_policy=(
                    cloudfront.ViewerProtocolPolicy.REDIRECT_TO_HTTPS
                ),
                function_associations=[
                    cloudfront.FunctionAssociation(
                        function=spa_fn,
                        event_type=(
                            cloudfront.FunctionEventType.VIEWER_REQUEST
                        ),
                    ),
                ],
            ),
            additional_behaviors=additional_behaviors,
            web_acl_id=web_acl_arn,
        )

        CfnOutput(
            self, "DistributionUrl",
            value=f"https://{distribution.distribution_domain_name}",
        )
        CfnOutput(
            self, "PaceUrl",
            value=(
                f"https://{distribution.distribution_domain_name}"
                f"/evaluate/"
            ),
        )
        CfnOutput(
            self, "ArchitectUrl",
            value=(
                f"https://{distribution.distribution_domain_name}"
                f"/architect/"
            ),
        )

        self.distribution = distribution
        self.frontend_bucket = frontend_bucket

    def _create_cloudfront_waf(self, waf_cfg):
        """Create a WAF WebACL for CloudFront (must be CLOUDFRONT scope).

        Rule order matters (#91). WAF evaluates rules by ascending
        priority and an `allow` action is TERMINATING, so the rate limit
        must be evaluated FIRST and the IP allowlist SECOND. With the
        allowlist at priority 1 (the previous arrangement) any allowlisted
        IP short-circuited evaluation before the rate-based rule ran —
        and because a non-empty allowlist also flips the default action to
        `block`, allowlisted traffic was the ONLY traffic reaching the
        rate limit, making that rule dead. Latent rather than live so far
        only because commercial and example-own-account both ship
        `allowed_cidrs: []`.
        """
        rules = []

        allowed_cidrs = waf_cfg.get("allowed_cidrs", [])

        rate_limit = waf_cfg.get("rate_limit", 2000)
        rules.append(
            wafv2.CfnWebACL.RuleProperty(
                name="RateLimit",
                priority=1,
                action=wafv2.CfnWebACL.RuleActionProperty(
                    block={},
                ),
                statement=wafv2.CfnWebACL.StatementProperty(
                    rate_based_statement=(
                        wafv2.CfnWebACL
                        .RateBasedStatementProperty(
                            limit=rate_limit,
                            aggregate_key_type="IP",
                        )
                    ),
                ),
                visibility_config=(
                    wafv2.CfnWebACL.VisibilityConfigProperty(
                        cloud_watch_metrics_enabled=True,
                        metric_name="RateLimit",
                        sampled_requests_enabled=True,
                    )
                ),
            )
        )

        if allowed_cidrs:
            ip_set = wafv2.CfnIPSet(
                self, "FrontendAllowedIpSet",
                addresses=allowed_cidrs,
                ip_address_version="IPV4",
                scope="CLOUDFRONT",
                name="Forge-Frontend-AllowedCIDRs",
            )

            rules.append(
                wafv2.CfnWebACL.RuleProperty(
                    name="AllowedCIDRs",
                    priority=2,
                    action=wafv2.CfnWebACL.RuleActionProperty(
                        allow={},
                    ),
                    statement=wafv2.CfnWebACL.StatementProperty(
                        ip_set_reference_statement=(
                            wafv2.CfnWebACL
                            .IPSetReferenceStatementProperty(
                                arn=ip_set.attr_arn,
                            )
                        ),
                    ),
                    visibility_config=(
                        wafv2.CfnWebACL.VisibilityConfigProperty(
                            cloud_watch_metrics_enabled=True,
                            metric_name="AllowedCIDRs",
                            sampled_requests_enabled=True,
                        )
                    ),
                )
            )

        if allowed_cidrs:
            default_action = (
                wafv2.CfnWebACL.DefaultActionProperty(block={})
            )
        else:
            default_action = (
                wafv2.CfnWebACL.DefaultActionProperty(allow={})
            )

        web_acl = wafv2.CfnWebACL(
            self, "FrontendWebAcl",
            default_action=default_action,
            scope="CLOUDFRONT",
            name="Forge-Frontend-WAF",
            visibility_config=(
                wafv2.CfnWebACL.VisibilityConfigProperty(
                    cloud_watch_metrics_enabled=True,
                    metric_name="ForgeFrontendWAF",
                    sampled_requests_enabled=True,
                )
            ),
            rules=rules,
        )

        return web_acl.attr_arn
