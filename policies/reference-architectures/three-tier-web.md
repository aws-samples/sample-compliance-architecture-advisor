# Reference Architecture: Three-Tier Web Application

## Overview
Standard three-tier web application with presentation, application, and data tiers. Suitable for traditional web applications, APIs with web frontends, and content management systems.

## Architecture

```
Internet
    │
    ▼
CloudFront (CDN + WAF)
    │
    ├── Static Assets → S3 Bucket (encrypted, private)
    │
    └── API Requests → ALB (HTTPS only, TLS 1.2+)
                          │
                    ┌─────┴─────┐
                    ▼           ▼
              ECS Fargate   ECS Fargate
              (AZ-1)        (AZ-2)
                    │           │
                    └─────┬─────┘
                          │
                    ┌─────┴─────┐
                    ▼           ▼
              Aurora Primary  Aurora Replica
              (AZ-1)          (AZ-2)
                          │
                    ElastiCache Redis
                    (Cluster Mode)
```

## Components

### Presentation Tier
- Amazon CloudFront for content delivery and edge caching
- AWS WAF attached to CloudFront distribution
- S3 bucket for static assets (React/Angular/Vue SPA)
- ACM certificate for custom domain

### Application Tier
- Application Load Balancer (internal or internet-facing based on requirements)
- Amazon ECS on Fargate for containerized application
- Minimum 2 tasks across 2 AZs for production
- Auto-scaling based on CPU/memory utilization
- AWS Secrets Manager for database credentials
- X-Ray for distributed tracing

### Data Tier
- Amazon Aurora PostgreSQL (Multi-AZ)
- Read replicas for read-heavy workloads
- ElastiCache Redis for session management and caching
- Automated backups with 7-day retention
- Encryption at rest with KMS CMK

### Supporting Services
- Amazon SQS for async processing
- Amazon SNS for notifications
- AWS Step Functions for complex workflows
- CloudWatch for monitoring and alerting
- CloudTrail for API audit logging

## Network Layout
- VPC with /16 CIDR
- 3 AZs with public, private, and isolated subnets
- NAT Gateway in each AZ (production)
- VPC endpoints for S3, DynamoDB, ECR, CloudWatch, Secrets Manager
- VPC Flow Logs enabled

## Security
- Security groups: ALB → ECS (app port only), ECS → Aurora (5432), ECS → Redis (6379)
- No direct internet access to application or database tiers
- IAM roles for ECS task execution and task roles (separate)
- KMS encryption for all data at rest
- TLS for all data in transit

## Estimated Sizing (Starting Point)
- ECS: 2 tasks, 0.5 vCPU, 1GB memory each
- Aurora: db.r6g.large (Multi-AZ)
- ElastiCache: cache.r6g.large (2 nodes)
- NAT Gateway: 3 (one per AZ)

## CloudFormation Parameters
- VPC CIDR range
- Environment name
- Application name
- Container image URI
- Database instance class
- Desired task count
