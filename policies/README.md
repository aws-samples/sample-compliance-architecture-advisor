# Sample policy corpus

The documents in this directory are fictional demonstration fixtures for FORGE. They summarize common regulated-workload concerns so users can exercise evaluation, human adjudication, remediation, and audit workflows.

They are not authoritative copies of CMMC, DFARS, FedRAMP, ITAR, NIST, corporate policy, legal requirements, or AWS service documentation. Do not use them as compliance or legal advice. Replace them with organization-approved source documents and have qualified reviewers validate every assessment before making architecture or deployment decisions.

## Loading the fixtures

The normal `sandbox` deployment starts without policy records. To opt in:

```bash
export AWS_REGION=us-east-1 AWS_DEFAULT_REGION=us-east-1
scripts/seed-pace-policies.sh
```

The script uploads nine fixtures and registers their metadata in the deployed `ForgeShared` DynamoDB table. Re-running it is idempotent because each fixture uses a deterministic identifier and S3 key.

The broader demonstration dataset is also opt-in:

```bash
scripts/forge-seed.sh
```

That command adds fictional evaluations and ArchitectIQ requests as well as policy content. Do not run it in an account that already contains records you need to preserve unless you have reviewed the deterministic seed keys.

## Supplying real policy documents

Before uploading real organizational material:

1. Confirm the deployment account is approved for the document's data classification.
2. Remove customer identifiers and secrets unless the account is approved to store them.
3. Verify retention, encryption, access, and audit requirements.
4. Assign policy-management access only to `forge-pace-admin` users.
5. Keep `forge-pace-reviewer` separate so evaluation and approval remain independent.
