# Security Requirements

## Encryption

### At Rest
- All data at rest must be encrypted using AWS KMS
- SSE-KMS is preferred over SSE-S3 for S3 buckets
- Customer-managed KMS keys (CMK) required for production workloads
- AWS-managed keys acceptable for non-production
- EBS volumes must be encrypted by default (account-level setting)
- RDS/Aurora must use encrypted storage
- DynamoDB must use AWS-owned or customer-managed encryption

### In Transit
- TLS 1.2 minimum for all communications
- TLS 1.3 preferred where supported
- No unencrypted HTTP endpoints (redirect HTTP to HTTPS)
- Internal service-to-service communication must use TLS
- Database connections must use SSL/TLS

### Key Management
- KMS key rotation must be enabled (annual automatic rotation)
- Key policies must follow least privilege
- No KMS key sharing across accounts without explicit approval
- Key deletion requires 30-day waiting period minimum

## Identity and Access Management

### IAM Policies
- All IAM policies must follow least privilege principle
- No wildcard (*) actions in production IAM policies
- No wildcard (*) resources in production IAM policies
- Use IAM policy conditions where possible (e.g., source IP, MFA)
- Service-linked roles preferred over custom roles where available

### Authentication
- AWS IAM Identity Center (SSO) is the only approved method for human access
- No IAM users with long-term access keys
- MFA required for all human access
- Service accounts must use IAM roles (not users)
- Cross-account access via IAM roles with external ID

### Secrets Management
- AWS Secrets Manager is required for all secrets (DB passwords, API keys, tokens)
- No secrets in environment variables, code, or configuration files
- Automatic rotation must be enabled where supported
- Secrets must be accessed at runtime, never baked into images/artifacts

## Logging and Monitoring

### Required Services
- AWS CloudTrail: Enabled in all accounts, all regions, with S3 + CloudWatch delivery
- Amazon GuardDuty: Enabled in all accounts
- AWS Config: Enabled with required rules for compliance
- VPC Flow Logs: Enabled on all VPCs
- S3 Access Logging: Enabled on all buckets containing sensitive data
- CloudWatch Logs: All application logs must be sent here

### Log Retention
- CloudTrail logs: 1 year minimum
- Application logs: 90 days minimum in CloudWatch, archived to S3
- VPC Flow Logs: 90 days minimum
- Access logs: 1 year minimum

### Alerting
- CloudWatch Alarms required for:
  - Unauthorized API calls
  - Root account usage
  - IAM policy changes
  - Security group changes
  - Network ACL changes
  - CloudTrail configuration changes

## Data Protection
- S3 Block Public Access must be enabled at the account level
- S3 buckets must have versioning enabled for production data
- DynamoDB point-in-time recovery must be enabled
- RDS automated backups with 7-day minimum retention
- No sensitive data in resource tags or names
