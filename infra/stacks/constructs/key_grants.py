"""Grant Lambda roles use of the shared data CMK.

The compute constructs give each function an explicit DynamoDB and S3
statement. With data_protection.cmk enabled, the table and buckets are
encrypted with a customer-managed key, and those statements do not cover
the key. Without kms:Decrypt and kms:GenerateDataKey every read and write
returns AccessDeniedException. This helper adds the key grant to the role
of every function in a stack, and does nothing when no CMK is configured.
"""
from aws_cdk import aws_lambda as _lambda
from constructs import IConstruct


def grant_data_key(scope: IConstruct, shared_stack) -> None:
    key = getattr(shared_stack, "data_key", None)
    if key is None:
        return
    for node in scope.node.find_all():
        if isinstance(node, _lambda.Function) and node.role is not None:
            key.grant_encrypt_decrypt(node)
