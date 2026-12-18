# Approved Deployment Methodologies

## Deployment Strategies

### Approved
- **Blue/Green Deployment** — Preferred for all production workloads. Maintains two identical environments and switches traffic after validation.
- **Canary Deployment** — Approved for high-traffic services. Routes a small percentage of traffic to the new version before full rollout.
- **Rolling Deployment** — Approved for ECS/EKS services with health checks. Updates instances in batches.
- **Immutable Deployment** — Approved for EC2-based workloads. Creates new instances with new version, then terminates old ones.

### Not Approved
- In-place deployment (modifying running instances)
- Manual deployments (SSH into servers to deploy)
- Deployments without rollback capability

## Infrastructure as Code

### Required
- All infrastructure must be defined as code (no manual console changes in production)
- **AWS CloudFormation** — Primary IaC tool
- **AWS CDK** — Approved for generating CloudFormation templates
- **Terraform** — Approved with state stored in S3 + DynamoDB locking

### Standards
- All templates must be version controlled in Git
- Templates must be parameterized (no hardcoded values for environment-specific settings)
- All resources must include required tags (see Tagging Standards)
- Templates must pass cfn-lint and cfn-nag validation before deployment
- Nested stacks or CDK constructs for reusable components

## CI/CD Pipeline Requirements

### Pipeline Structure
1. **Source** — Git repository (CodeCommit or approved GitHub)
2. **Build** — CodeBuild with approved build images
3. **Test** — Automated unit, integration, and security tests
4. **Deploy to Non-Prod** — Automated deployment to dev/staging
5. **Approval Gate** — Manual approval required before production
6. **Deploy to Production** — Blue/green or canary deployment
7. **Post-Deploy Validation** — Automated smoke tests and health checks

### Requirements
- All pipelines must include automated rollback on failure
- Security scanning (SAST/DAST) must be included in the pipeline
- Container image scanning required for containerized workloads
- Deployment notifications to team channels
- Pipeline execution logs retained for 90 days minimum

## Tagging Standards

### Required Tags
| Tag Key | Description | Example |
|---------|-------------|---------|
| Environment | Deployment environment | prod, staging, dev |
| Application | Application name | webapp, data-pipeline |
| Owner | Team or individual owner | platform-team |
| CostCenter | Cost allocation code | CC-12345 |
| DataClassification | Data sensitivity level | public, internal, confidential |
| Compliance | Compliance framework | hipaa, pci, sox, none |

### Tag Enforcement
- AWS Config rules must enforce required tags
- Resources without required tags will be flagged for remediation
- Non-compliant resources in production will trigger alerts
