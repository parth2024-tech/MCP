/**
 * Pluggable provider contracts and trust-isolation domain types for the
 * Confidence-Gated Hybrid RAG pipeline (Option A SQLite core, Option B pluggable).
 */

export type TrustTier = 1 | 2 | 3;

export type SourceKind = 'code' | 'skill' | 'doc' | 'adr' | 'config' | 'web';

export type NodeType = 'file' | 'symbol' | 'section' | 'skill' | 'adr';

export type EdgeType =
  | 'IMPORTS'
  | 'DEFINES'
  | 'CONTAINS'
  | 'REFERENCES'
  | 'SUPERSEDES'
  | 'REQUIRES_SKILL';

export type ConfidenceGateDecision = 'HIT' | 'FALLBACK_REQUIRED' | 'ABSTAIN';

export type ConfidenceGateReason =
  | 'OK'
  | 'INTERNAL_ENTITY_MISSING'
  | 'EXTERNAL_STALE_OR_MISS'
  | 'NO_EVIDENCE';

export interface ConfidenceGateResult {
  readonly decision: ConfidenceGateDecision;
  readonly reason: ConfidenceGateReason;
  readonly topConfidence: number;
  readonly entityCoverage: number;
  readonly missingInternalEntities: readonly string[];
  readonly requiresFreshness: boolean;
}

export interface RetrievalCandidate {
  readonly chunkId: number;
  readonly parentId: number;
  readonly docId: number;
  readonly tier: TrustTier;
  readonly authorityRank: number;
  readonly canonicalUri: string;
  readonly headingPath: string;
  readonly version: string;
  readonly indexedText: string;
  readonly rrfScore: number;
  readonly denseScore: number;
  readonly bm25Rank: number | null;
  readonly graphHopBoost: number;
}

export interface RerankResult {
  readonly chunkId: number;
  readonly relevanceScore: number;
  readonly rawLogit?: number;
}

export interface RerankerOptions {
  readonly topK: number;
  readonly signal?: AbortSignal;
  readonly timeoutMs: number;
}

export interface RerankerProvider {
  readonly id: string;
  readonly maxCandidates: number;
  warmup(): Promise<void>;
  rerank(
    query: string,
    candidates: readonly RetrievalCandidate[],
    options: RerankerOptions
  ): Promise<readonly RerankResult[]>;
  dispose(): Promise<void>;
}

export interface WebSearchHit {
  readonly url: string;
  readonly title: string;
  readonly snippet: string;
  readonly publishedAt?: string;
}

export interface SanitizedWebPage {
  readonly canonicalUrl: string;
  readonly title: string;
  readonly markdown: string;
  readonly contentHash: string;
  readonly simhash64: string;
  readonly fetchedAt: number;
  readonly ttlSeconds: number;
  readonly statusCode: number;
}

export interface SpendGuardPolicy {
  readonly maxDailyUsd: number;
  readonly maxCallsPerDay: number;
}

export interface WebFetcherProvider {
  readonly id: string;
  readonly spendPolicy: SpendGuardPolicy;
  search(
    query: string,
    opts: { readonly limit: number; readonly signal?: AbortSignal }
  ): Promise<readonly WebSearchHit[]>;
  fetchPage(
    url: string,
    opts: { readonly maxBytes: number; readonly timeoutMs: number; readonly signal?: AbortSignal }
  ): Promise<SanitizedWebPage>;
  dispose(): Promise<void>;
}

export interface ModelPinInfo {
  readonly modelId: string;
  readonly revision: string;
  readonly onnxSha256: string;
  readonly dimensions: number;
  readonly maxWordpieces: number;
}

export interface EmbeddingProvider {
  readonly pin: ModelPinInfo;
  embed(text: string): Promise<Float32Array>;
  countWordPieces(text: string): number;
}

export interface ChildChunkInput {
  readonly chunkIndex: number;
  readonly metadataPrefix: string;
  readonly bodyText: string;
  readonly indexedText: string;
  readonly symbolTokens: string;
  readonly wordpieceCount: number;
  readonly embedding: Float32Array;
}

export interface ParentSectionInput {
  readonly sectionKey: string;
  readonly headingPath: string;
  readonly startLine: number;
  readonly endLine: number;
  readonly tokenCount: number;
  readonly content: string;
  readonly children: readonly ChildChunkInput[];
}

export interface GraphNodeInput {
  readonly nodeId: string;
  readonly nodeType: NodeType;
  readonly label: string;
  readonly parentSectionKey?: string;
}

export interface GraphEdgeInput {
  readonly sourceId: string;
  readonly targetId: string;
  readonly edgeType: EdgeType;
  readonly weight?: number;
}

export interface DocumentUpsertInput {
  readonly tier: TrustTier;
  readonly authorityRank: number;
  readonly canonicalUri: string;
  readonly sourceKind: SourceKind;
  readonly title: string;
  readonly version: string;
  readonly contentHash: string;
  readonly simhash64?: string | null;
  readonly updatedAt: number;
  readonly expiresAt: number | null;
  readonly parents: readonly ParentSectionInput[];
  readonly nodes: readonly GraphNodeInput[];
  readonly edges: readonly GraphEdgeInput[];
}

export interface VectorSearchHit {
  readonly chunkId: number;
  readonly parentId: number;
  readonly docId: number;
  readonly tier: TrustTier;
  readonly authorityRank: number;
  readonly canonicalUri: string;
  readonly headingPath: string;
  readonly version: string;
  readonly indexedText: string;
  readonly score: number;
}

export interface Bm25SearchHit {
  readonly chunkId: number;
  readonly parentId: number;
  readonly docId: number;
  readonly tier: TrustTier;
  readonly authorityRank: number;
  readonly canonicalUri: string;
  readonly headingPath: string;
  readonly version: string;
  readonly indexedText: string;
  readonly bm25Score: number;
}

export interface ParentRecord {
  readonly parentId: number;
  readonly docId: number;
  readonly tier: TrustTier;
  readonly authorityRank: number;
  readonly canonicalUri: string;
  readonly sourceKind: SourceKind;
  readonly version: string;
  readonly sectionKey: string;
  readonly headingPath: string;
  readonly startLine: number;
  readonly endLine: number;
  readonly tokenCount: number;
  readonly content: string;
  readonly updatedAt?: number;
  readonly expiresAt?: number | null;
}

export interface SupersessionEdgeSummary {
  readonly byDocId: number;
  readonly byUri: string;
  readonly byTitle: string;
  readonly byTier: TrustTier;
  readonly byAuthorityRank: number;
}

export interface HydratedParentRecord extends ParentRecord {
  readonly title: string;
  readonly updatedAt: number;
  readonly expiresAt: number | null;
  readonly supersededBy: readonly SupersessionEdgeSummary[];
}

export interface GraphNeighbor {
  readonly sourceId: string;
  readonly targetId: string;
  readonly edgeType: EdgeType;
  readonly depth: number;
  readonly weight: number;
  readonly docId: number;
  readonly parentId: number | null;
}
