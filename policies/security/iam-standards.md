# IAM Standards

## Role Design

### Naming Convention
- Format: `{Environment}-{Application}-{Function}-Role`
- Example: `prod-webapp-api-Role`, `dev-dataproc-etl-Role`
- All roles must have a description explaining their purpose

### Trust Policies
- Limit trust to specific AWS services or accounts
- Use condition keys to restrict assume-role:
  - `aws:SourceAccount` for service roles
  - `sts:ExternalId` for cross-account roles
  - `aws:PrincipalOrgID` for organization-scoped trust

### Permission Boundaries
- Permission boundaries required for all roles created by application teams
- Central security team manages boundary policies
- Boundaries must prevent:
  - IAM policy/role modification outside boundaries
  - CloudTrail/Config/GuardDuty modification
  - VPC flow log deletion

## Service Control Policies (SCPs)
- Deny regions outside approved list (us-east-1, us-west-2 by default)
- Deny disabling CloudTrail, GuardDuty, Config
- Deny creating IAM users with console access
- Deny S3 public access modifications
- Deny leaving the AWS Organization

## Resource Policies
- S3 bucket policies must deny unencrypted uploads (`aws:SecureTransport`)
- KMS key policies must restrict to specific roles/accounts
- SQS/SNS policies must restrict to specific source accounts/services
- Lambda resource policies must specify source ARN conditions
