from aws_cdk import (
    aws_cloudwatch as cw,
    aws_cloudwatch_actions as cw_actions,
    aws_sns as sns,
    Duration,
)
from constructs import Construct


class MonitoringConstruct(Construct):
    """CloudWatch dashboard and alarms for ArchitectIQ.

    `api` is the API Gateway construct itself — either an
    `aws_apigatewayv2.HttpApi` (public) or an `aws_apigateway.RestApi`
    (private). It is passed as an object rather than an id on purpose: the
    two flavours publish DIFFERENT CloudWatch contracts, and asking the
    construct for its own metrics is the only way to get both right.

        HTTP API v2 : AWS/ApiGateway  5xx     / 4xx     dim {ApiId}
        REST API v1 : AWS/ApiGateway  5XXError/ 4XXError dim {ApiName}

    Previously this construct hard-coded the v2 contract for both and took
    an `is_private` flag whose if/else branches were character-for-
    character identical, so on the private partition Api5xxAlarm watched a
    metric name AND a dimension that API Gateway never publishes. With
    `treat_missing_data=NOT_BREACHING` the alarm sat in a permanent
    non-breaching state — it could never fire, silently. Both API classes
    expose the same four `metric_*` helpers, so no branch is needed here.
    """

    def __init__(
        self,
        scope: Construct,
        id: str,
        config: dict,
        lambda_functions: dict,
        requests_table,
        api,
    ):
        super().__init__(scope, id)

        # Fail synth rather than build alarms against a metric that cannot
        # exist. Anything passed here must be able to describe its own
        # CloudWatch metrics; an id/string cannot, which is exactly the
        # regression that produced the unfireable private-partition alarm.
        for required in (
            "metric_server_error",
            "metric_client_error",
            "metric_count",
            "metric_latency",
        ):
            if not callable(getattr(api, required, None)):
                raise TypeError(
                    "MonitoringConstruct needs an API Gateway construct "
                    f"exposing {required}(); got "
                    f"{type(api).__name__}. Pass the HttpApi/RestApi "
                    "object, not its id — otherwise the API alarms watch "
                    "metrics the deployed API never publishes."
                )

        mon_cfg = config.get("monitoring", {})
        thresholds = mon_cfg.get("thresholds", {})

        alarm_actions = []
        topic_arn = mon_cfg.get("sns_topic_arn", "")
        if topic_arn:
            topic = sns.Topic.from_topic_arn(
                self, "AlarmTopic", topic_arn,
            )
            alarm_actions.append(cw_actions.SnsAction(topic))

        # --- Lambda metrics and alarms ---
        lambda_widgets = []
        lambda_alarms = []

        for name, fn in lambda_functions.items():
            errors_metric = fn.metric_errors(
                period=Duration.minutes(5),
                statistic="Sum",
            )
            duration_metric = fn.metric_duration(
                period=Duration.minutes(5),
                statistic="p99",
            )
            invocations_metric = fn.metric_invocations(
                period=Duration.minutes(5),
                statistic="Sum",
            )
            throttles_metric = fn.metric_throttles(
                period=Duration.minutes(5),
                statistic="Sum",
            )

            error_alarm = cw.Alarm(
                self, f"{name}ErrorAlarm",
                metric=errors_metric,
                threshold=thresholds.get("lambda_errors", 5),
                evaluation_periods=2,
                comparison_operator=(
                    cw.ComparisonOperator
                    .GREATER_THAN_OR_EQUAL_TO_THRESHOLD
                ),
                alarm_description=(
                    f"Lambda {name} errors >= "
                    f"{thresholds.get('lambda_errors', 5)} "
                    f"for 2 consecutive periods"
                ),
                treat_missing_data=cw.TreatMissingData.NOT_BREACHING,
            )

            duration_alarm = cw.Alarm(
                self, f"{name}DurationAlarm",
                metric=duration_metric,
                threshold=thresholds.get(
                    "lambda_duration_p99_ms", 10000
                ),
                evaluation_periods=3,
                comparison_operator=(
                    cw.ComparisonOperator
                    .GREATER_THAN_OR_EQUAL_TO_THRESHOLD
                ),
                alarm_description=(
                    f"Lambda {name} p99 duration >= "
                    f"{thresholds.get('lambda_duration_p99_ms', 10000)}"
                    f"ms for 3 consecutive periods"
                ),
                treat_missing_data=cw.TreatMissingData.NOT_BREACHING,
            )

            for alarm in [error_alarm, duration_alarm]:
                for action in alarm_actions:
                    alarm.add_alarm_action(action)
                lambda_alarms.append(alarm)

            lambda_widgets.append(
                cw.GraphWidget(
                    title=f"{name} Invocations & Errors",
                    left=[invocations_metric],
                    right=[errors_metric],
                    width=12,
                )
            )
            lambda_widgets.append(
                cw.GraphWidget(
                    title=f"{name} Duration (p99) & Throttles",
                    left=[duration_metric],
                    right=[throttles_metric],
                    width=12,
                )
            )

        # --- DynamoDB metrics and alarms ---
        table_name = requests_table.table_name

        ddb_read_throttles = cw.Metric(
            namespace="AWS/DynamoDB",
            metric_name="ReadThrottleEvents",
            dimensions_map={"TableName": table_name},
            period=Duration.minutes(5),
            statistic="Sum",
        )
        ddb_write_throttles = cw.Metric(
            namespace="AWS/DynamoDB",
            metric_name="WriteThrottleEvents",
            dimensions_map={"TableName": table_name},
            period=Duration.minutes(5),
            statistic="Sum",
        )
        ddb_errors = cw.Metric(
            namespace="AWS/DynamoDB",
            metric_name="SystemErrors",
            dimensions_map={"TableName": table_name},
            period=Duration.minutes(5),
            statistic="Sum",
        )

        ddb_throttle_alarm = cw.Alarm(
            self, "DDBThrottleAlarm",
            metric=cw.MathExpression(
                expression="reads + writes",
                using_metrics={
                    "reads": ddb_read_throttles,
                    "writes": ddb_write_throttles,
                },
                period=Duration.minutes(5),
            ),
            threshold=thresholds.get("ddb_throttles", 10),
            evaluation_periods=2,
            comparison_operator=(
                cw.ComparisonOperator
                .GREATER_THAN_OR_EQUAL_TO_THRESHOLD
            ),
            alarm_description=(
                "DynamoDB throttle events >= "
                f"{thresholds.get('ddb_throttles', 10)} "
                "for 2 consecutive periods"
            ),
            treat_missing_data=cw.TreatMissingData.NOT_BREACHING,
        )
        for action in alarm_actions:
            ddb_throttle_alarm.add_alarm_action(action)

        # --- API Gateway metrics ---
        # Sourced from the API construct so the metric names and dimensions
        # match whichever flavour was actually deployed (see class docstring).
        api_5xx = api.metric_server_error(
            period=Duration.minutes(5),
            statistic="Sum",
        )
        api_4xx = api.metric_client_error(
            period=Duration.minutes(5),
            statistic="Sum",
        )
        api_count = api.metric_count(
            period=Duration.minutes(5),
            statistic="Sum",
        )
        api_latency = api.metric_latency(
            period=Duration.minutes(5),
            statistic="p99",
        )

        api_5xx_alarm = cw.Alarm(
            self, "Api5xxAlarm",
            metric=api_5xx,
            threshold=thresholds.get("api_5xx", 10),
            evaluation_periods=2,
            comparison_operator=(
                cw.ComparisonOperator
                .GREATER_THAN_OR_EQUAL_TO_THRESHOLD
            ),
            alarm_description=(
                "API Gateway 5xx errors >= "
                f"{thresholds.get('api_5xx', 10)} "
                "for 2 consecutive periods"
            ),
            treat_missing_data=cw.TreatMissingData.NOT_BREACHING,
        )
        for action in alarm_actions:
            api_5xx_alarm.add_alarm_action(action)

        api_widgets = [
            cw.GraphWidget(
                title="API Gateway Requests",
                left=[api_count],
                right=[api_5xx, api_4xx],
                width=12,
            ),
            cw.GraphWidget(
                title="API Gateway Latency (p99)",
                left=[api_latency],
                width=12,
            ),
        ]

        # --- Dashboard ---
        self.dashboard = cw.Dashboard(
            self, "Dashboard",
            dashboard_name="Forge",
            default_interval=Duration.hours(3),
            widgets=[
                [cw.TextWidget(
                    markdown="# Forge Monitoring",
                    width=24, height=1,
                )],
                [cw.TextWidget(
                    markdown="## API Gateway",
                    width=24, height=1,
                )],
                api_widgets,
                [cw.TextWidget(
                    markdown="## Lambda Functions",
                    width=24, height=1,
                )],
                *[
                    lambda_widgets[i:i + 2]
                    for i in range(0, len(lambda_widgets), 2)
                ],
                [cw.TextWidget(
                    markdown="## DynamoDB",
                    width=24, height=1,
                )],
                [
                    cw.GraphWidget(
                        title="DynamoDB Throttles",
                        left=[ddb_read_throttles, ddb_write_throttles],
                        width=12,
                    ),
                    cw.GraphWidget(
                        title="DynamoDB System Errors",
                        left=[ddb_errors],
                        width=12,
                    ),
                ],
                [cw.TextWidget(
                    markdown="## Alarms",
                    width=24, height=1,
                )],
                [cw.AlarmStatusWidget(
                    title="Alarm Status",
                    alarms=[
                        *lambda_alarms,
                        ddb_throttle_alarm,
                        api_5xx_alarm,
                    ],
                    width=24,
                )],
            ],
        )
