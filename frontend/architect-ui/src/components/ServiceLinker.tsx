import { Fragment } from 'react'

const AWS_SERVICES = [
  'Amazon EKS', 'Amazon ECS', 'Amazon EC2', 'Amazon S3', 'Amazon RDS',
  'Amazon DynamoDB', 'Amazon Aurora', 'Amazon ElastiCache', 'Amazon SQS',
  'Amazon SNS', 'Amazon Kinesis', 'Amazon MSK', 'Amazon OpenSearch',
  'Amazon Redshift', 'Amazon CloudFront', 'Amazon Route 53',
  'AWS Lambda', 'AWS Fargate', 'AWS Step Functions', 'AWS WAF',
  'AWS CloudFormation', 'AWS IAM', 'AWS KMS', 'AWS Secrets Manager',
  'Amazon Cognito', 'Amazon API Gateway', 'AWS Direct Connect',
  'Amazon VPC', 'Amazon EventBridge', 'AWS Glue', 'Amazon Bedrock',
  'Amazon SageMaker', 'Amazon GuardDuty', 'AWS Config',
  'Amazon CloudWatch', 'AWS Systems Manager', 'Amazon EFS',
  'Amazon FSx', 'AWS Transit Gateway', 'Amazon MQ',
]

function slugify(s: string) {
  return s.toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-+|-+$/g, '')
}

const SERVICE_PATTERN = new RegExp(
  `(${AWS_SERVICES.map(s => s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')).join('|')})`,
  'g'
)

export function linkifyServices(text: string): (string | JSX.Element)[] {
  const parts = text.split(SERVICE_PATTERN)
  return parts.map((part, i) => {
    if (AWS_SERVICES.includes(part)) {
      const slug = slugify(part)
      return (
        <a
          key={i}
          href={`/evaluate/evaluations/${slug}/results`}
          title={`View PACE evaluation for ${part}`}
          style={{
            color: 'var(--accent, #f5b400)',
            textDecoration: 'underline',
            textUnderlineOffset: '3px',
          }}
        >
          {part}
        </a>
      )
    }
    return <Fragment key={i}>{part}</Fragment>
  })
}

export function ServiceLinkedText({ children }: { children: string }) {
  return <>{linkifyServices(children)}</>
}
