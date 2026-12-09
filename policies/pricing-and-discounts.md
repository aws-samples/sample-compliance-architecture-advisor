# AWS Pricing & Discount Programs

This document defines the organization's active discount programs and pricing commitments. The AI architecture advisor uses this information to provide accurate cost estimates that reflect actual spend rather than on-demand pricing.

## Active Discount Programs

### Enterprise Discount Program (EDP)

| Parameter | Value |
|-----------|-------|
| EDP Tier | — |
| Discount Percentage | 0% |
| Commitment Period | — |
| Annual Commit ($) | — |
| Eligible Services | All AWS services |
| Expiration Date | — |

> **Customization:** Update the table above with your organization's EDP terms. The discount percentage applies as a flat reduction across all eligible AWS service spend.

### Compute Savings Plans

| Plan Type | Commitment ($/hr) | Term | Payment Option | Discount vs On-Demand |
|-----------|-------------------|------|----------------|----------------------|
| Compute Savings Plan | $0.00 | — | — | 0% |

> **Customization:** Add rows for each active Savings Plan. Compute Savings Plans apply to EC2, Fargate, and Lambda usage regardless of instance family, size, OS, or region.

### EC2 Instance Savings Plans

| Instance Family | Region | Commitment ($/hr) | Term | Discount vs On-Demand |
|-----------------|--------|-------------------|------|----------------------|
| — | — | $0.00 | — | 0% |

> **Customization:** Add rows for each EC2 Instance Savings Plan. These are locked to a specific instance family and region but offer deeper discounts.

### Reserved Instances

| Service | Instance Type | Region | Term | Payment | Quantity | Discount vs On-Demand |
|---------|--------------|--------|------|---------|----------|----------------------|
| RDS Aurora | — | — | — | — | 0 | 0% |
| ElastiCache | — | — | — | — | 0 | 0% |
| OpenSearch | — | — | — | — | 0 | 0% |
| Redshift | — | — | — | — | 0 | 0% |

> **Customization:** Add rows for each active Reserved Instance. RIs apply to specific instance types in specific regions.

## Pricing Rules for Cost Estimation

When generating cost estimates, apply discounts in this priority order:

1. **Reserved Instances** — If the architecture uses a service/instance type with an active RI, use the RI price.
2. **Savings Plans** — If compute usage (EC2, Fargate, Lambda) is covered by an active Savings Plan, apply the SP rate.
3. **EDP** — Apply the EDP discount percentage to all remaining spend not covered by RIs or SPs.
4. **On-Demand** — Use on-demand pricing only for usage exceeding all commitments.

### Free Tier Considerations

Do NOT include AWS Free Tier in cost estimates. Assume production workloads that exceed free tier limits.

### Pricing Region

Use pricing for the deployment region specified in the workload request. If no region is specified, default to us-east-1 pricing.

## Service-Specific Pricing Guidance

### Compute

| Service | Pricing Model | Key Metric | Typical Range |
|---------|--------------|------------|---------------|
| AWS Lambda | Per-request + duration | Requests/month, avg duration (ms), memory (MB) | $0.20/1M requests + $0.0000166667/GB-s |
| ECS Fargate | Per vCPU-hour + GB-hour | vCPU count, memory, hours/month | $0.04048/vCPU-hr, $0.004445/GB-hr |
| EC2 | Per instance-hour | Instance type, hours/month | Varies by type |

### Storage

| Service | Pricing Model | Key Metric | Typical Range |
|---------|--------------|------------|---------------|
| S3 Standard | Per GB-month + requests | GB stored, GET/PUT requests | $0.023/GB-mo, $0.005/1K PUTs |
| EBS gp3 | Per GB-month + IOPS/throughput | GB provisioned | $0.08/GB-mo |
| EFS | Per GB-month | GB stored | $0.30/GB-mo (Standard) |

### Database

| Service | Pricing Model | Key Metric | Typical Range |
|---------|--------------|------------|---------------|
| Aurora PostgreSQL | Per instance-hour + storage + I/O | Instance class, storage GB, I/O requests | $0.10/ACU-hr (Serverless v2) |
| DynamoDB | Per RCU/WCU or per-request | Read/write units or requests | $1.25/1M write requests (on-demand) |
| ElastiCache Redis | Per node-hour | Node type, number of nodes | Varies by node type |

### Networking

| Service | Pricing Model | Key Metric | Typical Range |
|---------|--------------|------------|---------------|
| NAT Gateway | Per hour + per GB processed | Hours, GB processed | $0.045/hr + $0.045/GB |
| ALB | Per hour + LCU | Hours, new connections, active connections, bandwidth | $0.0225/hr + $0.008/LCU-hr |
| Data Transfer Out | Per GB | GB transferred to internet | $0.09/GB (first 10TB) |

### AI/ML

| Service | Pricing Model | Key Metric | Typical Range |
|---------|--------------|------------|---------------|
| Bedrock (Claude Sonnet) | Per input/output token | Input tokens, output tokens | $3.00/1M input, $15.00/1M output |
| Bedrock (Titan Embeddings) | Per input token | Input tokens | $0.02/1M tokens |
| OpenSearch Serverless | Per OCU-hour | OCUs (indexing + search) | $0.24/OCU-hr (min 2 OCUs each) |

## Cost Estimate Output Format

When providing cost estimates, use this structure:

```
## Cost Estimate

### Assumptions
- [List all assumptions about usage patterns, data volumes, traffic]

### Monthly Cost Breakdown

| Service | Usage Assumption | Unit Cost | Monthly Cost |
|---------|-----------------|-----------|--------------|
| ... | ... | ... | $X.XX |
| **TOTAL** | | | **$X,XXX.XX** |

### Annual Cost
- On-Demand Annual: $XX,XXX
- With Active Discounts: $XX,XXX (X% savings)

### Cost Optimization Recommendations
- [Specific recommendations for reducing cost]
```
