import json

import aws_cdk as cdk
from aws_cdk import (
    aws_iam as iam,
    aws_opensearchserverless as aoss,
    aws_bedrock as bedrock,
    CfnOutput,
)
from constructs import Construct

from .constructs.key_grants import grant_data_key_decrypt


class KnowledgeBaseStack(cdk.Stack):
    """Bedrock RAG stack: OpenSearch Serverless vector store + Knowledge
    Base + data sources + the ArchitectIQ agent.

    The shared S3 buckets live in SharedStack; this stack reads the policy
    bucket from there and points a Bedrock Knowledge Base at its
    `policies/` prefixes. When
    `features.knowledge_base` is on it stands up the full RAG pipeline and
    publishes `agent_id` / `agent_alias_id` for the ArchitectIQ Lambdas to
    consume (replacing the old PLACEHOLDER context values).

    Ordering matters and is enforced with explicit dependencies:
      security policies → collection → (access policy) → KB →
      data sources; KB → agent → alias.

    THE AOSS VECTOR INDEX IS NOT CREATED BY THIS STACK. It is created
    out of band (operator, via CLI/Dashboard) and the KB is pointed at
    it by name once `features.kb_index_ready` is set. This is deliberate
    and load-bearing — see the long note on `kb_index_ready` below. The
    short version: our network policy is private (AllowFromPublic:false,
    SourceServices:[bedrock]) so the collection is never publicly reachable, and a private AOSS
    collection categorically refuses index-creation calls from any source
    that is not an admitted network principal. CloudFormation's
    AWS::OpenSearchServerless::Index handler signs with the cfn-exec role
    — an IAM principal, not the Bedrock service — so its data-plane
    CreateIndex call hits the collection endpoint from a source the
    network policy does not admit and is rejected at the network layer
    with HTTP 401 (x-aoss-response-hint: X01:network-policy-deny), which
    surfaces as InvalidCredentials / NotStabilized and rolls the stack
    back. This is a NETWORK-policy denial (401), NOT a data-access-policy
    problem (which would be a 403); making the cfn-exec role a
    data-access principal, or strengthening resource dependencies, cannot
    fix a 401 — the two live at different layers.

    Two footguns are therefore named explicitly below:
      1. (403 layer) Any IAM principal that DOES create the index must be
         a data-access principal on the collection. The cfn-exec role is
         kept on the data-access policy for the out-of-band operator case.
      2. (401 layer) A private collection admits index creation only from
         an admitted network source (an AOSS-managed VPC endpoint, or
         Bedrock's own quick-create flow — which does not apply to a
         bring-your-own collection). CloudFormation is not such a source,
         so we do not create the index in-stack.
    """

    def __init__(
        self,
        scope: Construct,
        id: str,
        shared_stack,
        config: dict,
        **kwargs,
    ):
        super().__init__(scope, id, **kwargs)

        partition = config["partition"]

        # The shared buckets are NOT re-exposed as attributes of this
        # stack (#95). Downstream stacks read them off SharedStack, which
        # owns them; the old `kb_stack.policy_bucket` / `kb_stack.cfn_bucket`
        # pass-through only added a hop and an unnecessary coupling. This
        # stack still needs the policy bucket itself, as a local, to point
        # the KB data sources at it.
        policy_bucket = shared_stack.policy_bucket

        # KB data-source layout. process-evaluation writes Markdown under
        # `validated_prefix`; each prefix below becomes a KB data source so
        # `inclusionPrefixes` and the Lambda env vars agree.
        #
        # sync-policies.sh uploads the whole policies/ tree, but only
        # prefixes wired as a data source are indexed. Anything missing is
        # uploaded and then silently unretrievable (#151).
        #
        # HARD CEILING: 5 data sources per knowledge base. Bedrock quota
        # L-679D8304, "(Knowledge Bases) Data sources per knowledge base",
        # is 5 and NOT adjustable. (The widely-cited 200 is L-F02D918A,
        # "(Managed Knowledge Bases)", which does not apply here - this KB
        # is type=VECTOR on OPENSEARCH_SERVERLESS, i.e. customer-managed.)
        # The five below fill that quota exactly. Adding a sixth makes the
        # stack undeployable: CreateDataSource fails mid-update and leaves
        # ForgeKnowledgeBase in UPDATE_ROLLBACK, on the stack that owns the
        # AOSS collection and the live agent alias.
        #
        # policies/security/, policies/networking/ and policies/deployment/
        # are therefore still NOT indexed. That needs an S3 layout change or
        # a second KB, not another entry here - tracked separately.
        # infra/tests/test_kb_data_sources.py pins both the ceiling and the
        # known gap.
        self.validated_prefix = "validated-services/"
        self.compliance_prefix = "compliance-frameworks/"
        self.approved_prefix = "approved-services/"
        self.pricing_prefix = "pricing-and-discounts.md"
        self.reference_arch_prefix = "reference-architectures/"

        CfnOutput(
            self, "ValidatedServicesPrefix",
            value=f"s3://{policy_bucket.bucket_name}/"
                  f"{self.validated_prefix}",
        )

        # Defaults so downstream stacks can always read these attributes.
        # They stay as PLACEHOLDER when the KB isn't provisioned, which
        # keeps ArchitectIQ deployable (invoke_agent just has nothing to
        # call) in KB-less partitions like iso.
        self.kb_role = None
        self.knowledge_base_id = None
        self.agent_id = "PLACEHOLDER"
        self.agent_alias_id = "PLACEHOLDER"

        # kb_index_ready gates the whole RAG build on the AOSS vector
        # index already existing.
        #
        # WHY THIS FLAG EXISTS. The vector index cannot be created from
        # inside this stack (see the class docstring: a private,
        # Bedrock-only AOSS collection returns HTTP 401
        # network-policy-deny to CloudFormation's Index handler, because
        # the cfn-exec role is not an admitted network source). The index
        # is instead created out of band by an operator — via the AWS CLI
        # or the OpenSearch Dashboard from a temporarily-permitted source
        # — using the exact `index_name` / `vector_field` / `text_field`
        # / `metadata_field` / `vector_dimension` wired below, so the KB
        # storage config and the real index agree. Once that index
        # exists, the operator flips `features.kb_index_ready: true` and
        # redeploys; the KB and agent are then built against the
        # pre-existing index (CfnKnowledgeBase references it by name, no
        # CDK dependency on an in-stack Index resource).
        #
        # DEPLOYABLE IN BOTH STATES. With the flag off (default: no
        # config sets it), the collection + policies still stand up but
        # the KB / agent / data sources are skipped, exactly like a
        # KB-less partition — ArchitectIQ stays deployable and simply
        # ungrounded (invoke_agent no-ops against the PLACEHOLDER alias).
        # This is strictly better than the old behavior, where the
        # in-stack Index resource 401'd and rolled back the entire
        # ForgeKnowledgeBase stack — the stack that owns the live
        # collection and agent alias.
        kb_enabled = (
            config["features"].get("knowledge_base", False)
            and config["features"].get("bedrock", False)
        )
        if not kb_enabled:
            return

        index_ready = config["features"].get("kb_index_ready", False)

        embeddings_model = config["bedrock"]["embeddings_model_id"]
        model_id = config["bedrock"]["model_id"]
        embeddings_model_arn = (
            f"arn:{partition}:bedrock:{self.region}::"
            f"foundation-model/{embeddings_model}"
        )

        # AOSS resource naming (3-32 chars, lowercase). Index/field names
        # follow the Bedrock managed-index convention.
        collection_name = "forge-kb"
        index_name = "bedrock-knowledge-base-default-index"
        vector_field = "bedrock-knowledge-base-default-vector"
        text_field = "AMAZON_BEDROCK_TEXT_CHUNK"
        metadata_field = "AMAZON_BEDROCK_METADATA"
        # Titan Text Embeddings v2 emits 1024-dim vectors.
        vector_dimension = 1024

        # --- IAM: KB role (Bedrock assumes this to read S3 + embed + AOSS)
        self.kb_role = iam.Role(
            self, "KBRole",
            assumed_by=iam.ServicePrincipal("bedrock.amazonaws.com"),
            inline_policies={
                "S3Access": iam.PolicyDocument(statements=[
                    iam.PolicyStatement(
                        actions=["s3:GetObject", "s3:ListBucket"],
                        resources=[
                            policy_bucket.bucket_arn,
                            f"{policy_bucket.bucket_arn}/*",
                        ],
                    ),
                ]),
                "BedrockEmbeddings": iam.PolicyDocument(statements=[
                    iam.PolicyStatement(
                        actions=["bedrock:InvokeModel"],
                        resources=[embeddings_model_arn],
                    ),
                ]),
            },
        )
        # Data CMK (data_protection.cmk): ingestion reads the policy bucket
        # as this role, and the role writes no table or bucket, so it gets
        # kms:Decrypt only (see constructs/key_grants.py). The agent role
        # below reads no table or bucket and gets no key grant.
        grant_data_key_decrypt(shared_stack, self.kb_role)
        # aoss:APIAccessAll is scoped to the specific collection below,
        # once the collection exists (its id isn't known until then).
        # Kept off the inline policy to avoid collection/* (#37).

        # --- IAM: Agent resource role (Bedrock Agent runtime) ---
        agent_role = iam.Role(
            self, "AgentRole",
            role_name="ForgeArchitectAgentRole",
            assumed_by=iam.ServicePrincipal("bedrock.amazonaws.com"),
            inline_policies={
                "InvokeModel": iam.PolicyDocument(statements=[
                    iam.PolicyStatement(
                        actions=["bedrock:InvokeModel"],
                        # Cross-region inference profile fans out to any
                        # us-* region; the FM ARN must match all regions.
                        resources=[
                            f"arn:{partition}:bedrock:*::"
                            f"foundation-model/*",
                            f"arn:{partition}:bedrock:{self.region}:"
                            f"{self.account}:inference-profile/*",
                        ],
                    ),
                ]),
                "Retrieve": iam.PolicyDocument(statements=[
                    iam.PolicyStatement(
                        actions=[
                            "bedrock:Retrieve",
                            "bedrock:RetrieveAndGenerate",
                        ],
                        resources=[
                            f"arn:{partition}:bedrock:{self.region}:"
                            f"{self.account}:knowledge-base/*"
                        ],
                    ),
                ]),
            },
        )

        # The CloudFormation execution role creates the AOSS index; it must
        # be a data-access principal. Default CDK bootstrap qualifier is
        # hnb659fds; allow an override for custom bootstraps.
        qualifier = config.get("bedrock", {}).get(
            "cdk_qualifier", "hnb659fds"
        )
        cfn_exec_role_arn = (
            f"arn:{partition}:iam::{self.account}:role/"
            f"cdk-{qualifier}-cfn-exec-role-{self.account}-{self.region}"
        )

        # --- AOSS security policies (must precede the collection) ---
        encryption_policy = aoss.CfnSecurityPolicy(
            self, "KbEncryptionPolicy",
            name="forge-kb-enc",
            type="encryption",
            policy=json.dumps({
                "Rules": [{
                    "ResourceType": "collection",
                    "Resource": [f"collection/{collection_name}"],
                }],
                "AWSOwnedKey": True,
            }),
        )

        # No public access. Account hygiene tooling commonly removes
        # AllowFromPublic:true from AOSS network policies, which breaks the
        # KB. Service-based access lets Bedrock reach the collection
        # without a public endpoint, so the collection is never exposed and
        # the Knowledge Base integration keeps working.
        network_policy = aoss.CfnSecurityPolicy(
            self, "KbNetworkPolicy",
            name="forge-kb-net",
            type="network",
            policy=json.dumps([{
                "Rules": [
                    {
                        "ResourceType": "collection",
                        "Resource": [f"collection/{collection_name}"],
                    },
                ],
                "AllowFromPublic": False,
                "SourceServices": ["bedrock.amazonaws.com"],
            }]),
        )

        # Least privilege: list the specific data-plane actions Bedrock
        # Knowledge Bases need instead of aoss:*. The agent role is not a
        # principal: it reaches the vector store only through Bedrock
        # Retrieve, which runs as the KB role. The CloudFormation execution
        # role keeps index management only.
        data_access_policy = aoss.CfnAccessPolicy(
            self, "KbAccessPolicy",
            name="forge-kb-access",
            type="data",
            policy=json.dumps([{
                "Rules": [
                    {
                        "ResourceType": "index",
                        "Resource": [f"index/{collection_name}/*"],
                        "Permission": [
                            "aoss:CreateIndex",
                            "aoss:DescribeIndex",
                            "aoss:UpdateIndex",
                            "aoss:DeleteIndex",
                            "aoss:ReadDocument",
                            "aoss:WriteDocument",
                        ],
                    },
                    {
                        "ResourceType": "collection",
                        "Resource": [f"collection/{collection_name}"],
                        "Permission": [
                            "aoss:DescribeCollectionItems",
                            "aoss:CreateCollectionItems",
                            "aoss:UpdateCollectionItems",
                        ],
                    },
                ],
                "Principal": [
                    self.kb_role.role_arn,
                    cfn_exec_role_arn,
                ],
            }]),
        )

        # --- AOSS collection (vector search) ---
        collection = aoss.CfnCollection(
            self, "KbCollection",
            name=collection_name,
            type="VECTORSEARCH",
            description="FORGE compliance knowledge base vector store",
        )
        collection.add_dependency(encryption_policy)
        collection.add_dependency(network_policy)

        # Scope the KB role's AOSS data-plane access to this collection
        # only (#37) — collection ARNs use the collection id, known now
        # that the collection is declared.
        self.kb_role.add_to_policy(iam.PolicyStatement(
            actions=["aoss:APIAccessAll"],
            resources=[
                f"arn:{partition}:aoss:{self.region}:{self.account}"
                f":collection/{collection.attr_id}"
            ],
        ))

        # --- Vector index: created OUT OF BAND, not by this stack ---
        #
        # We intentionally do NOT declare an
        # AWS::OpenSearchServerless::Index here. A private AOSS collection
        # (AllowFromPublic:false + SourceServices:[bedrock], above —
        # unchanged) rejects CloudFormation's Index
        # handler with HTTP 401 network-policy-deny, because the cfn-exec
        # role is not an admitted network source (see the class
        # docstring). Ordering/dependency tweaks and data-access-policy
        # principals cannot fix a 401 — it is a network-layer denial.
        #
        # The operator creates the index before flipping
        # `features.kb_index_ready: true`, from a temporarily-permitted
        # source (CLI/Dashboard), with EXACTLY these settings so the KB
        # storage config below matches the live index:
        #
        #   PUT bedrock-knowledge-base-default-index
        #   {
        #     "settings": {"index": {"knn": true,
        #                            "knn.algo_param.ef_search": 512}},
        #     "mappings": {"properties": {
        #       "bedrock-knowledge-base-default-vector": {
        #         "type": "knn_vector", "dimension": 1024,
        #         "method": {"name": "hnsw", "engine": "faiss",
        #                    "space_type": "l2",
        #                    "parameters": {"ef_construction": 512,
        #                                   "m": 16}}},
        #       "AMAZON_BEDROCK_TEXT_CHUNK": {"type": "text"},
        #       "AMAZON_BEDROCK_METADATA": {"type": "text",
        #                                   "index": false}}}
        #   }
        #
        # If `kb_index_ready` is not yet set, stop here: the collection
        # and its policies exist, but the KB/agent/data sources are not
        # built (ArchitectIQ stays deployable, ungrounded). This keeps the
        # stack deployable instead of rolling it back on the 401.
        if not index_ready:
            CfnOutput(self, "KBRoleArn", value=self.kb_role.role_arn)
            CfnOutput(self, "CollectionEndpoint",
                      value=collection.attr_collection_endpoint)
            CfnOutput(
                self, "KbIndexReady",
                value=(
                    "false — create the AOSS index out of band, then set "
                    "features.kb_index_ready: true and redeploy to build "
                    "the KB + agent."
                ),
            )
            # Reset the KB-dependent outputs to PLACEHOLDER so downstream
            # stacks still read deployable attributes (same contract as a
            # KB-less partition).
            self.knowledge_base_id = None
            self.agent_id = "PLACEHOLDER"
            self.agent_alias_id = "PLACEHOLDER"
            return

        # data_access_policy is referenced only to keep the explicit
        # ordering intent visible; the KB (which Bedrock creates while
        # reaching the collection as an admitted SourceService) depends on
        # the collection, and the access policy must already grant the KB
        # role before Bedrock validates the index.
        _ = data_access_policy

        # --- Bedrock Knowledge Base ---
        kb = bedrock.CfnKnowledgeBase(
            self, "KnowledgeBase",
            name="forge-compliance-kb",
            role_arn=self.kb_role.role_arn,
            description=(
                "Compliance frameworks, approved services, PACE-validated "
                "assessments, and pricing — grounding for ArchitectIQ."
            ),
            knowledge_base_configuration=(
                bedrock.CfnKnowledgeBase
                .KnowledgeBaseConfigurationProperty(
                    type="VECTOR",
                    vector_knowledge_base_configuration=(
                        bedrock.CfnKnowledgeBase
                        .VectorKnowledgeBaseConfigurationProperty(
                            embedding_model_arn=embeddings_model_arn,
                        )
                    ),
                )
            ),
            storage_configuration=(
                bedrock.CfnKnowledgeBase.StorageConfigurationProperty(
                    type="OPENSEARCH_SERVERLESS",
                    opensearch_serverless_configuration=(
                        bedrock.CfnKnowledgeBase
                        .OpenSearchServerlessConfigurationProperty(
                            collection_arn=collection.attr_arn,
                            vector_index_name=index_name,
                            field_mapping=(
                                bedrock.CfnKnowledgeBase
                                .OpenSearchServerlessFieldMappingProperty(
                                    vector_field=vector_field,
                                    text_field=text_field,
                                    metadata_field=metadata_field,
                                )
                            ),
                        )
                    ),
                )
            ),
        )
        # KB validates the (pre-existing, out-of-band) index at create
        # time by reaching the collection as an admitted SourceService, so
        # the collection and its data-access policy must be live first.
        kb.add_dependency(collection)
        kb.add_dependency(data_access_policy)
        self.knowledge_base_id = kb.attr_knowledge_base_id

        # --- Data sources: one per policy prefix ---
        # At the 5-source quota ceiling (L-679D8304, not adjustable). Do not
        # add a sixth: see the comment on the prefixes above.
        data_source_prefixes = {
            "ValidatedServices": self.validated_prefix,
            "ComplianceFrameworks": self.compliance_prefix,
            "ApprovedServices": self.approved_prefix,
            "Pricing": self.pricing_prefix,
            "ReferenceArchitectures": self.reference_arch_prefix,
        }
        for ds_id, prefix in data_source_prefixes.items():
            ds = bedrock.CfnDataSource(
                self, f"KbDataSource{ds_id}",
                knowledge_base_id=kb.attr_knowledge_base_id,
                name=f"forge-{ds_id.lower()}",
                # Keep vectors when a source object is deleted; PACE
                # re-writes validated-services in place.
                data_deletion_policy="RETAIN",
                data_source_configuration=(
                    bedrock.CfnDataSource
                    .DataSourceConfigurationProperty(
                        type="S3",
                        s3_configuration=(
                            bedrock.CfnDataSource
                            .S3DataSourceConfigurationProperty(
                                bucket_arn=policy_bucket.bucket_arn,
                                inclusion_prefixes=[prefix],
                            )
                        ),
                    )
                ),
            )
            ds.add_dependency(kb)

        # --- ArchitectIQ Bedrock Agent + alias ---
        agent = bedrock.CfnAgent(
            self, "ArchitectAgent",
            agent_name="forge-architect-agent",
            agent_resource_role_arn=agent_role.role_arn,
            foundation_model=model_id,
            # auto_prepare bumps the DRAFT version on every change so the
            # alias always routes to current instructions/KB wiring.
            auto_prepare=True,
            idle_session_ttl_in_seconds=600,
            instruction=(
                "You are an AWS Solutions Architect for US defense "
                "contractors. Ground every recommendation in the "
                "compliance frameworks, approved-services lists, "
                "PACE-validated service assessments, and pricing data in "
                "your knowledge base. Only recommend services present in "
                "the approved-services documents. Cite the specific policy "
                "document for every compliance claim. If a requirement or "
                "price is not documented, say UNVERIFIED rather than "
                "guessing. Never invent services, controls, or pricing."
            ),
            knowledge_bases=[
                bedrock.CfnAgent.AgentKnowledgeBaseProperty(
                    knowledge_base_id=kb.attr_knowledge_base_id,
                    description=(
                        "Compliance frameworks, approved services, "
                        "validated assessments, and pricing."
                    ),
                    knowledge_base_state="ENABLED",
                ),
            ],
        )
        self.agent_id = agent.attr_agent_id

        agent_alias = bedrock.CfnAgentAlias(
            self, "ArchitectAgentAlias",
            agent_alias_name="live",
            agent_id=agent.attr_agent_id,
        )
        self.agent_alias_id = agent_alias.attr_agent_alias_id

        CfnOutput(self, "KBRoleArn", value=self.kb_role.role_arn)
        CfnOutput(self, "KnowledgeBaseId", value=kb.attr_knowledge_base_id)
        CfnOutput(self, "CollectionEndpoint",
                  value=collection.attr_collection_endpoint)
        CfnOutput(self, "AgentId", value=agent.attr_agent_id)
        CfnOutput(self, "AgentAliasId",
                  value=agent_alias.attr_agent_alias_id)
