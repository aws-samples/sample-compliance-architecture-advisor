# Networking Standards

## VPC Design

### CIDR Allocation
- Production VPCs: /16 CIDR blocks (e.g., 10.0.0.0/16)
- Non-production VPCs: /20 CIDR blocks minimum
- All CIDR ranges must be registered in the central IPAM before use
- No overlapping CIDR ranges across accounts

### Subnet Design
- Minimum 3 Availability Zones for production workloads
- 2 AZs acceptable for non-production
- Subnet types required:
  - **Public subnets** — Only for ALB/NLB and NAT Gateways
  - **Private subnets** — For application workloads (Lambda, ECS, EC2)
  - **Isolated subnets** — For databases (no internet route)

### Internet Access
- All outbound internet access must go through NAT Gateway
- NAT Gateway required in each AZ for production (HA)
- Single NAT Gateway acceptable for non-production
- No direct internet access for application or database tiers

## Connectivity Patterns

### Cross-VPC
- AWS Transit Gateway is the only approved method for VPC-to-VPC connectivity
- VPC Peering is NOT approved
- Transit Gateway route tables must follow least-privilege routing

### Cross-Account
- AWS RAM (Resource Access Manager) for sharing Transit Gateway
- AWS PrivateLink for service-to-service communication across accounts
- No cross-account security group references

### On-Premises
- AWS Direct Connect with VPN backup is the approved pattern
- All Direct Connect connections must be encrypted (MACsec or VPN overlay)
- Site-to-Site VPN acceptable as primary only for non-production

### AWS Service Access
- VPC Endpoints (Gateway type) required for S3 and DynamoDB
- VPC Endpoints (Interface type / PrivateLink) required for all other AWS services accessed from VPC
- No AWS API calls should traverse the public internet from within a VPC

## DNS
- Amazon Route 53 Private Hosted Zones for internal DNS
- Route 53 Resolver for hybrid DNS (on-premises integration)
- All DNS queries must be logged via Route 53 Query Logging

## Load Balancing
- ALB for HTTP/HTTPS workloads (required for web applications)
- NLB for TCP/UDP workloads or extreme performance requirements
- All internet-facing load balancers must have:
  - AWS WAF attached
  - Access logging enabled to S3
  - TLS 1.2 minimum
  - Valid ACM certificate

## Network Security
- Network ACLs: Use as a secondary defense layer; keep rules simple
- Security Groups: Primary network access control
  - No 0.0.0.0/0 ingress except ports 80/443 on public ALBs
  - All security group rules must have descriptions
  - Prefer security group references over CIDR-based rules for internal traffic
- VPC Flow Logs: Required on all VPCs, sent to CloudWatch Logs
