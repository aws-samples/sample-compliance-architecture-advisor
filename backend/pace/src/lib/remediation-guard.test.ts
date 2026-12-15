// Unit tests for the remediation snippet deny-list (PCSR F30).
import { test } from 'node:test';
import assert from 'node:assert/strict';

import {
  screenRemediation,
  screenRemediationCode,
  AI_GENERATED_LABEL,
} from './remediation-guard.js';

const allowed = (code: string) => assert.equal(screenRemediationCode(code).allowed, true, code);
const blocked = (code: string) => assert.equal(screenRemediationCode(code).allowed, false, code);

test('allows a scoped IAM policy', () => {
  allowed(
    JSON.stringify({
      Version: '2012-10-17',
      Statement: [
        { Effect: 'Allow', Action: ['s3:GetObject'], Resource: 'arn:aws:s3:::bucket/prefix/*' },
      ],
    })
  );
});

test('allows an SCP Deny statement with wildcard action', () => {
  allowed(
    JSON.stringify({
      Statement: [{ Effect: 'Deny', Action: '*', Resource: '*', Condition: {} }],
    })
  );
});

test('allows a private bucket and a restricted ingress rule', () => {
  allowed(
    JSON.stringify({
      Resources: {
        B: { Type: 'AWS::S3::Bucket', Properties: { PublicAccessBlockConfiguration: { BlockPublicAcls: true } } },
        SG: { Type: 'AWS::EC2::SecurityGroupIngress', Properties: { CidrIp: '10.0.0.0/16' } },
      },
    })
  );
});

test('allows a CLI command that revokes public ingress', () => {
  allowed('aws ec2 revoke-security-group-ingress --group-id sg-1 --protocol tcp --port 22 --cidr 0.0.0.0/0');
});

test('allows YAML with scoped actions', () => {
  allowed('Statement:\n  - Effect: Allow\n    Action:\n      - s3:GetObject\n    Resource: arn:aws:s3:::b/*');
});

test('blocks wildcard action and resource in Allow JSON', () => {
  blocked(JSON.stringify({ Statement: [{ Effect: 'Allow', Action: '*', Resource: 'arn:aws:s3:::b' }] }));
  blocked(JSON.stringify({ Statement: [{ Effect: 'Allow', Action: ['s3:*'], Resource: 'arn:aws:s3:::b' }] }));
  blocked(JSON.stringify({ Statement: [{ Effect: 'Allow', Action: 's3:GetObject', Resource: '*' }] }));
  blocked(JSON.stringify({ Statement: [{ Effect: 'Allow', Action: 's3:GetObject', Principal: { AWS: '*' } }] }));
});

test('blocks wildcard privilege in YAML and inline text', () => {
  blocked('Statement:\n  - Effect: Allow\n    Action:\n      - "iam:*"\n    Resource: arn:aws:s3:::b');
  blocked('Action: "*"');
  blocked('"Resource": ["*"]');
});

test('blocks public ingress', () => {
  blocked(JSON.stringify({ Properties: { CidrIp: '0.0.0.0/0' } }));
  blocked(JSON.stringify({ Properties: { CidrIpv6: '::/0' } }));
  blocked('CidrIp: 0.0.0.0/0');
  blocked('cidr_blocks = ["0.0.0.0/0"]');
});

test('blocks public databases', () => {
  blocked(JSON.stringify({ Properties: { PubliclyAccessible: true } }));
  blocked('PubliclyAccessible: true');
});

test('blocks public buckets and public ACLs', () => {
  blocked(JSON.stringify({ Properties: { AccessControl: 'PublicRead' } }));
  blocked(JSON.stringify({ Properties: { AccessControl: 'AuthenticatedRead' } }));
  blocked('AccessControl: PublicReadWrite');
  blocked('aws s3api put-bucket-acl --bucket b --acl public-read');
  blocked(JSON.stringify({ PublicAccessBlockConfiguration: { BlockPublicPolicy: false } }));
  blocked('RestrictPublicBuckets: false');
});

test('replaces a blocked snippet with a note and keeps allowed ones', () => {
  const bad = { type: 'IAM' as const, summary: 's', code: '{"Statement":[{"Effect":"Allow","Action":"*","Resource":"*"}]}' };
  const out = screenRemediation(bad);
  assert.notEqual(out.code, bad.code);
  assert.match(out.code, /withheld/);
  assert.match(out.code, /wildcard privilege/);
  assert.equal(out.summary, 's');

  const good = { type: 'IAM' as const, summary: 's', code: '{"Statement":[{"Effect":"Allow","Action":"s3:GetObject","Resource":"arn:aws:s3:::b/k"}]}' };
  assert.equal(screenRemediation(good), good);
});

test('label constant is the agreed wording', () => {
  assert.equal(AI_GENERATED_LABEL, 'AI-generated, not reviewed');
});
