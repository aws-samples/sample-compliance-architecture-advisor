"""Grant roles use of the shared data CMK, sized to each role's data access.

With data_protection.cmk enabled, SharedStack encrypts the DynamoDB table and
the policy and CFN template buckets with one customer-managed key. A role's
DynamoDB and S3 statements do not cover that key, so a role that reads or
writes that data also needs a key grant, and the grant follows the access:

- A role with no table or bucket access gets no key grant.
- A role that only reads the table or a bucket gets kms:Decrypt. DynamoDB
  decrypts the table key for each caller, and S3 GetObject needs Decrypt.
- A role that writes the table or a bucket gets the encrypt/decrypt set.
  So does the presigner, because its signature authorizes the browser's
  upload. S3 PutObject needs kms:GenerateDataKey, and multipart uploads and
  every read also need kms:Decrypt.

Callers name each role explicitly. Nothing here walks the construct tree, so
a new function gets no key access until its role is added at a call site.
Both helpers do nothing when no CMK is configured.
"""
from aws_cdk import aws_iam as iam


def _data_key(shared_stack):
    return getattr(shared_stack, "data_key", None)


def grant_data_key_decrypt(shared_stack, *grantees: iam.IGrantable) -> None:
    """kms:Decrypt on the data key, for roles that only read the data."""
    key = _data_key(shared_stack)
    if key is None:
        return
    for grantee in grantees:
        key.grant_decrypt(grantee)


def grant_data_key_encrypt_decrypt(
    shared_stack, *grantees: iam.IGrantable,
) -> None:
    """Encrypt and decrypt on the data key, for writers and the presigner."""
    key = _data_key(shared_stack)
    if key is None:
        return
    for grantee in grantees:
        key.grant_encrypt_decrypt(grantee)
