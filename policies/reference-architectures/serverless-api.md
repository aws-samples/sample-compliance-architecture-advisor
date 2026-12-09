# Reference Architecture: Serverless API

## Overview
Fully serverless API backend suitable for REST/GraphQL APIs, microservices, and event-driven applications. Zero server management with automatic scaling.

## Architecture

```
Internet
    │
    ▼
API Gateway (REST/HTTP API)
    │ (WAF + Custom Domain + ACM Cert)
    ▼
AWS Lambda Functions
    │
    ├── DynamoDB (primary data store)
    ├── S3 (file storage)
    ├── SQS (async processing)
    ├── EventBridge (event routing)
    └── Step Functions (workflows)
```

## Components

### API Layer
- Amazon API Gateway (HTTP API preferred for cost, REST API for advanced features)
- Custom domain with ACM certificate
- API key and usage plan for rate limiting
- Request validation enabled
- CloudWatch logging for all API calls

### Compute
- AWS Lambda functions (Python, Node.js, or Go)
- Provisioned concurrency for latency-sensitive endpoints
- Lambda Layers for shared dependencies
- X-Ray tracing enabled
- Memory: 256MB-1024MB based on workload

### Data
- Amazon DynamoDB with on-demand capacity
- Point-in-time recovery enabled
- DynamoDB Streams for change data capture
- S3 for file/object storage with lifecycle policies
- ElastiCache only if sub-millisecond caching is required

### Integration
- Amazon SQS for decoupling and async processing
- Amazon EventBridge for event-driven patterns
- AWS Step Functions for multi-step workflows
- Amazon SNS for fan-out notifications

## Security
- IAM authorizer or Cognito User Pools for authentication
- Lambda execution roles with least-privilege policies
- VPC-attached Lambda only when accessing VPC resources
- Environment variables encrypted with KMS
- No secrets in code — use Secrets Manager

## Monitoring
- CloudWatch Logs for all Lambda functions
- CloudWatch Metrics: Duration, Errors, Throttles, ConcurrentExecutions
- CloudWatch Alarms for error rates and throttling
- X-Ray for end-to-end tracing
- CloudWatch Synthetics for API health monitoring
