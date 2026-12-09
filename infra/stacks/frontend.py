import aws_cdk as cdk
from aws_cdk import (
    aws_s3 as s3,
    aws_cloudfront as cloudfront,
    aws_cloudfront_origins as origins,
    aws_iam as iam,
    aws_wafv2 as wafv2,
    CfnOutput,
    RemovalPolicy,
)
from constructs import Construct

# serve_method values that are served by the S3 static-website path
# (#36). `alb` is govcloud/iso's declared method; neither partition has a
# VPC in this app and ALB cannot target S3 natively, so the website
# endpoint is the serving mechanism there. See _configure_s3_website.
S3_WEBSITE_SERVE_METHODS = ("s3_website", "alb")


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
        frontend_cfg = config.get("frontend", {})
        waf_cfg = config.get("waf", {})

        # Bucket shape depends on the serving path (#36). The CloudFront
        # path keeps the original private-bucket configuration verbatim —
        # OAI reads it and no public access is ever needed. The website
        # path needs website documents and, if (and only if) the operator
        # has opted in, a relaxed public-access block so a bucket policy
        # can be attached. Default stays BLOCK_ALL.
        website_enabled = serve_method in S3_WEBSITE_SERVE_METHODS
        # Deliberately NOT falling back to waf.allowed_cidrs. Reusing the
        # WAF allowlist would mean flipping serve_method on a config that
        # already has one (private has RFC1918 ranges) silently relaxed the
        # bucket's public-access block. Opting a bucket open is its own
        # decision and needs its own key.
        website_allowed_cidrs = frontend_cfg.get("allowed_cidrs", [])
        website_public_read = frontend_cfg.get("public_read", False)
        # Fail closed: without an explicit allowlist or an explicit
        # public_read opt-in we do NOT relax the bucket's public-access
        # block and do NOT attach a read policy. The stack then behaves
        # exactly as it did before this change (bucket only) rather than
        # silently publishing a bucket in a FedRAMP/IL4/SECRET partition.
        website_reachable = website_enabled and bool(
            website_allowed_cidrs or website_public_read
        )

        bucket_kwargs = {
            "removal_policy": RemovalPolicy.DESTROY,
            "auto_delete_objects": True,
        }
        if website_reachable:
            bucket_kwargs["website_index_document"] = "index.html"
            # SPA fallback: unknown paths under /evaluate/ and
            # /architect/ resolve to the app shell instead of an S3 404.
            bucket_kwargs["website_error_document"] = "index.html"
            bucket_kwargs["block_public_access"] = s3.BlockPublicAccess(
                block_public_acls=True,
                ignore_public_acls=True,
                # Both must be False for a bucket policy that grants
                # s3:GetObject to be attachable AND honored. This is the
                # one deliberate relaxation, gated on the operator's
                # explicit opt-in above.
                block_public_policy=False,
                restrict_public_buckets=False,
            )
        else:
            bucket_kwargs["block_public_access"] = (
                s3.BlockPublicAccess.BLOCK_ALL
            )

        frontend_bucket = s3.Bucket(
            self, "FrontendBucket", **bucket_kwargs,
        )

        CfnOutput(
            self, "FrontendBucketName",
            value=frontend_bucket.bucket_name,
        )
        CfnOutput(self, "ApiUrl", value=api_url or "")
        CfnOutput(self, "PaceApiUrl", value=pace_api_url or "")

        if serve_method != "cloudfront":
            self.frontend_bucket = frontend_bucket
            self._configure_s3_website(
                frontend_bucket,
                serve_method=serve_method,
                website_enabled=website_enabled,
                website_reachable=website_reachable,
                allowed_cidrs=website_allowed_cidrs,
                public_read=website_public_read,
            )
            return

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

    def _configure_s3_website(
        self, bucket, serve_method, website_enabled,
        website_reachable, allowed_cidrs, public_read,
    ):
        """Serving path for the partitions that have no CloudFront (#36).

        govcloud and iso declare `serve_method: alb`, and private declares
        `internal_alb`. Before this method existed, all three fell through
        an early return that created the bucket and emitted
        `DistributionUrl: "N/A"` — no serving resource of any kind, so
        three of five partitions could not deliver the UI at all.

        What this does implement: S3 static website hosting on the same
        frontend bucket, gated behind an explicit operator opt-in.
        `frontend.allowed_cidrs` scopes anonymous reads by source IP;
        `frontend.public_read: true` is the unrestricted alternative. With
        neither set the bucket stays BLOCK_ALL and no policy is attached —
        a deliberate fail-closed default, because relaxing a bucket's
        public-access block in a FedRAMP-High / IL4 / SECRET partition is
        the operator's call, not a default this code should make for them.
        Note that either opt-in necessarily turns OFF BlockPublicPolicy and
        RestrictPublicBuckets (S3 website endpoints are anonymous-read by
        construction), which `snyk iac test` reports as two High findings.
        That tradeoff is the reason this is opt-in and not the default.

        What this does NOT implement: a real load balancer in front of S3.
        An ALB cannot target an S3 bucket natively; doing it properly needs
        either a proxy Lambda target (handler code, which lives outside
        infra/) or IP targets pointing at an S3 interface-endpoint ENI
        (a custom resource to resolve the ENI addresses). `internal_alb`
        (private) therefore still has no UI target — the private partition
        is internet-isolated, so the public website endpoint is NOT a
        valid substitute there and is intentionally not offered.
        """
        if not website_enabled:
            # internal_alb (private) and any future method.
            CfnOutput(
                self, "DistributionUrl",
                value=(
                    f"N/A — serve_method '{serve_method}' has no serving "
                    "resource. An internal ALB cannot target S3 directly; "
                    "it needs a proxy target. UI is NOT served."
                ),
            )
            return

        if not website_reachable:
            CfnOutput(
                self, "DistributionUrl",
                value=(
                    "N/A — S3 website hosting is configured but not "
                    "enabled: set frontend.allowed_cidrs (preferred) or "
                    "frontend.public_read: true to make the UI readable. "
                    "Bucket remains private; UI is NOT served."
                ),
            )
            return

        if allowed_cidrs:
            bucket.add_to_resource_policy(iam.PolicyStatement(
                sid="AllowWebsiteReadFromAllowedCIDRs",
                effect=iam.Effect.ALLOW,
                principals=[iam.AnyPrincipal()],
                actions=["s3:GetObject"],
                resources=[f"{bucket.bucket_arn}/*"],
                conditions={
                    "IpAddress": {"aws:SourceIp": allowed_cidrs},
                },
            ))
            access_note = f"source-IP restricted to {allowed_cidrs}"
        else:
            bucket.add_to_resource_policy(iam.PolicyStatement(
                sid="AllowWebsitePublicRead",
                effect=iam.Effect.ALLOW,
                principals=[iam.AnyPrincipal()],
                actions=["s3:GetObject"],
                resources=[f"{bucket.bucket_arn}/*"],
            ))
            access_note = (
                "UNRESTRICTED anonymous read (frontend.public_read: true)"
            )

        website_url = bucket.bucket_website_url

        # DistributionUrl keeps its name so deploy tooling that reads the
        # output for "where is the UI" keeps working across serve methods.
        CfnOutput(self, "DistributionUrl", value=website_url)
        CfnOutput(
            self, "WebsiteAccessMode", value=access_note,
        )
        CfnOutput(
            self, "PaceUrl", value=f"{website_url}/evaluate/",
        )
        CfnOutput(
            self, "ArchitectUrl", value=f"{website_url}/architect/",
        )
        # The deploy script uploads the landing page under `landing/`, so
        # the site root is not the landing page on the website endpoint
        # (unlike CloudFront, which rewrites `/` via a viewer function).
        CfnOutput(
            self, "LandingUrl", value=f"{website_url}/landing/",
        )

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
