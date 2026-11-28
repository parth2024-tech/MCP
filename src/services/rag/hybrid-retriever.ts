import type {
  Bm25SearchHit,
  ConfidenceGateResult,
  EmbeddingProvider,
  RerankResult,
  RerankerOptions,
  RerankerProvider,
  RetrievalCandidate,
  ParentRecord,
  TrustTier,
  VectorSearchHit,
  WebFetcherProvider,
} from '../../types/rag-providers';
import { RagStore } from './rag-store';
import { DEFAULT_MAX_BYTES, DEFAULT_TOTAL_TIMEOUT_MS } from './ssrf-guard';
import { extractQueryIdentifiers, tokenizeProseForFts } from './symbols';
import { Tier3CacheIngestor } from './tier3-cache';

export class NoopReranker implements RerankerProvider {
  readonly id = 'noop-rrf';
  readonly maxCandidates = 100;

  async warmup(): Promise<void> {}

  async rerank(
    _query: string,
    candidates: readonly RetrievalCandidate[],
    options: RerankerOptions
  ): Promise<readonly RerankResult[]> {
    return candidates.slice(0, options.topK).map((c) => ({
      chunkId: c.chunkId,
      relevanceScore: c.rrfScore,
    }));
  }

  async dispose(): Promise<void> {}
}

export interface HybridRetrieverConfig {
  readonly rrfK?: number;
  readonly denseWeight?: number;
  readonly bm25Weight?: number;
  readonly graphWeight?: number;
  readonly channelPoolSize?: number;
  readonly seedAnchors?: number;
  readonly graphNeighborLimit?: number;
  readonly maxParentsPerDoc?: number;
  readonly topKParents?: number;
  readonly minLocalCosine?: number;
  readonly externalFreshCosineFloor?: number;
}

const DEFAULT_CONFIG: Required<HybridRetrieverConfig> = {
  rrfK: 60,
  denseWeight: 1.15,
  bm25Weight: 1.25,
  graphWeight: 0.45,
  channelPoolSize: 60,
  seedAnchors: 8,
  graphNeighborLimit: 24,
  maxParentsPerDoc: 2,
  topKParents: 10,
  minLocalCosine: 0.30,
  externalFreshCosineFloor: 0.72,
};

export interface RetrievedParentItem {
  readonly parent: ParentRecord;
  readonly rrfScore: number;
  readonly rerankScore: number;
  readonly denseScore: number;
  readonly bm25Score: number | null;
  readonly graphHopBoost: number;
}

export interface HybridRetrieveResult {
  readonly gate: ConfidenceGateResult;
  readonly results: readonly RetrievedParentItem[];
  readonly candidatesEvaluated: number;
  readonly graphInjectedCount: number;
  readonly latencyMs: number;
}

const EXTERNAL_FRESHNESS_RE =
  /\b(latest|this\s+week|current(?:ly)?|recent(?:ly)?|today|2025|2026|pricing|per[- ]1m[- ]token|rate\s+limit|quota|cve|advisory|deprecation|deadline|breaking(?:\s+(?:api|schema))?\s+changes|changelog|released?|migration|prebuilt\s+binaries|new\s+syntax|webhook|payload\s+format|endpoint)\b/i;

const EXTERNAL_VERSION_RE = /\b(?:v\d+(?:\.\d+)*|\d+\.\d+(?:\+|\.\d+)*)\b/g;

const INTERNAL_ANCHOR_RE =
  /\b(?:in|of|from)\s+this\s+(?:repo|repository|codebase|project)\b|\b(?:src|docs|skills|evals|scripts|tests)\/[A-Za-z0-9_.-]*|\bASE_[A-Z0-9_]+\b|\base-mcp-server\b/i;

interface ParentAggregate {
  readonly parentId: number;
  readonly docId: number;
  readonly tier: TrustTier;
  readonly authorityRank: number;
  readonly canonicalUri: string;
  readonly headingPath: string;
  readonly version: string;
  representativeChunkId: number;
  indexedText: string;
  denseRank: number | null;
  denseScore: number;
  bm25Rank: number | null;
  bm25Score: number | null;
  graphRank: number | null;
  graphHopBoost: number;
}

function edgePriority(edgeType: string): number {
  switch (edgeType) {
    case 'IMPORTS':
    case 'REFERENCES':
    case 'SUPERSEDES':
    case 'REQUIRES_SKILL':
      return 1.0;
    case 'DEFINES':
      return 0.45;
    case 'CONTAINS':
      return 0.35;
    default:
      return 0.3;
  }
}

export function evaluateConfidenceGate(
  query: string,
  store: RagStore,
  denseHits: readonly VectorSearchHit[],
  bm25Hits: readonly Bm25SearchHit[],
  topParents: readonly RetrievedParentItem[],
  cfg: Required<HybridRetrieverConfig>,
  postFallback = false
): ConfidenceGateResult {
  const maxCosine = denseHits.length > 0 ? denseHits[0].score : 0;
  const maxBm25 = bm25Hits.length > 0 ? bm25Hits[0].bm25Score : 0;

  const ids = extractQueryIdentifiers(query);
  const missingFilePaths: string[] = [];
  const missingIdentifiers: string[] = [];
  let matchedCount = 0;

  for (const fp of ids.filePaths) {
    // Package specs like "v4.0" already filtered; only check file paths / repo files
    if (store.hasIndexedPath(fp)) {
      matchedCount++;
    } else {
      missingFilePaths.push(fp);
    }
  }

  for (const sym of [...ids.envOrConstants, ...ids.codeSymbols, ...ids.kebabTokens]) {
    if (store.hasIndexedIdentifier(sym)) {
      matchedCount++;
    } else {
      missingIdentifiers.push(sym);
    }
  }

  const totalIdents = ids.filePaths.length + ids.envOrConstants.length + ids.codeSymbols.length + ids.kebabTokens.length;
  const entityCoverage = totalIdents > 0 ? matchedCount / totalIdents : 1.0;

  // Inspect prose lexical overlap against top retrieved parent content
  const queryTerms = tokenizeProseForFts(query);
  const topCorpusText = topParents
    .slice(0, 5)
    .map((p) => `${p.parent.canonicalUri} ${p.parent.headingPath} ${p.parent.content}`)
    .join('\n')
    .toLowerCase();

  let termHits = 0;
  for (const t of queryTerms) {
    if (topCorpusText.includes(t)) termHits++;
  }
  const proseCoverage = queryTerms.length > 0 ? termHits / queryTerms.length : 0;

  // Check if explicit version strings from the query (outside ADR numbers) exist in retrieved text
  const rawVersions = (query.match(EXTERNAL_VERSION_RE) ?? []).filter(
    (v) => !/^00\d\d$/.test(v)
  );
  const missingVersions = rawVersions.filter((v) => !topCorpusText.includes(v.toLowerCase()));

  const hasExplicitInternalAnchor = INTERNAL_ANCHOR_RE.test(query);
  const hasPartialLocalMatch = matchedCount > 0 && (missingFilePaths.length > 0 || missingIdentifiers.length > 0);
  const hasExternalMarker = EXTERNAL_FRESHNESS_RE.test(query);
  const hasExternalVersionMiss = missingVersions.length > 0 && !hasExplicitInternalAnchor;

  // Anchored Repo-Subject Co-occurrence Check:
  // If the query targets a known repo code/doc entity (e.g. AuthMiddleware.ts, EmbeddingService, DeadLetterQueue),
  // verify any secondary technical proper nouns/symbols actually appear in that doc's 2-hop neighborhood
  // or anywhere in repo code/ADR files (ignoring unrelated community tutorials in skills/).
  const anchorDocIds = store.findRepoAnchorDocIds(ids.filePaths, [...ids.codeSymbols, ...ids.properNouns]);
  const missingInAnchor: string[] = [];

  if (anchorDocIds.length > 0 && (!hasExternalMarker || ids.filePaths.length > 0 || hasExplicitInternalAnchor)) {
    const secondaryTerms = [
      ...ids.envOrConstants,
      ...ids.codeSymbols,
      ...ids.properNouns,
    ];
    missingInAnchor.push(...store.findMissingTermsInAnchorNeighborhood(anchorDocIds, secondaryTerms));
  }

  // If explicit internal scope ("in this repo", "ase-mcp-server"), require proper nouns to exist in repo code/ADRs.
  const missingProperInRepo: string[] = [];
  if (hasExplicitInternalAnchor && !hasExternalMarker) {
    for (const pn of ids.properNouns) {
      if (!store.hasIndexedInCodeOrDocs(pn)) {
        missingProperInRepo.push(pn);
      }
    }
  }

  const requiresFreshness =
    !hasExplicitInternalAnchor &&
    anchorDocIds.length === 0 &&
    (hasExternalMarker || hasExternalVersionMiss) &&
    missingFilePaths.length === 0;

  // 1. Fail-closed ABSTAIN on explicit missing internal file paths (e.g. src/services/context-optimizer.js, Cargo.toml)
  if (missingFilePaths.length > 0 && !hasExternalMarker) {
    return {
      decision: 'ABSTAIN',
      reason: 'INTERNAL_ENTITY_MISSING',
      topConfidence: maxCosine,
      entityCoverage,
      missingInternalEntities: [...missingFilePaths, ...missingIdentifiers],
      requiresFreshness: false,
    };
  }

  // 2. Fail-closed ABSTAIN on internal repo queries with missing internal entities or ungrounded cross-tier pairings
  if (
    missingInAnchor.length > 0 ||
    missingProperInRepo.length > 0 ||
    ((hasExplicitInternalAnchor || hasPartialLocalMatch) &&
      missingIdentifiers.length > 0 &&
      !hasExternalMarker)
  ) {
    return {
      decision: 'ABSTAIN',
      reason: 'INTERNAL_ENTITY_MISSING',
      topConfidence: maxCosine,
      entityCoverage,
      missingInternalEntities: Array.from(
        new Set([...missingFilePaths, ...missingIdentifiers, ...missingInAnchor, ...missingProperInRepo])
      ),
      requiresFreshness: false,
    };
  }

  // 3. Fresh Tier 3 cache hit satisfies freshness queries only when non-expired Tier 3 evidence grounds entities & relevance
  const tier3Parents = topParents.filter((p) => p.parent.tier === 3);
  const hasTier3Evidence = tier3Parents.length > 0;
  const maxTier3Cosine = tier3Parents.reduce((m, p) => Math.max(m, p.denseScore), 0);
  const maxTier3Bm25 = tier3Parents.reduce((m, p) => Math.max(m, p.bm25Score ?? 0), 0);
  const tier3CorpusText = tier3Parents
    .slice(0, 3)
    .map((p) => `${p.parent.canonicalUri} ${p.parent.headingPath} ${p.parent.content}`)
    .join('\n')
    .toLowerCase();
  let tier3TermHits = 0;
  for (const t of queryTerms) {
    if (tier3CorpusText.includes(t)) tier3TermHits++;
  }
  const tier3ProseCoverage = queryTerms.length > 0 ? tier3TermHits / queryTerms.length : 0;
  const tier3Relevant =
    hasTier3Evidence &&
    missingVersions.length === 0 &&
    missingIdentifiers.length === 0 &&
    entityCoverage >= 1 &&
    (maxTier3Cosine >= cfg.minLocalCosine || maxTier3Bm25 >= 2.0) &&
    (tier3ProseCoverage >= 0.45 || maxTier3Cosine >= cfg.externalFreshCosineFloor);

  if (postFallback) {
    if (
      topParents.length === 0 ||
      missingFilePaths.length > 0 ||
      missingIdentifiers.length > 0 ||
      missingInAnchor.length > 0 ||
      missingProperInRepo.length > 0 ||
      missingVersions.length > 0 ||
      !tier3Relevant
    ) {
      return {
        decision: 'ABSTAIN',
        reason:
          missingFilePaths.length > 0 || missingInAnchor.length > 0 || missingProperInRepo.length > 0
            ? 'INTERNAL_ENTITY_MISSING'
            : 'NO_EVIDENCE',
        topConfidence: maxCosine,
        entityCoverage,
        missingInternalEntities: Array.from(
          new Set([...missingFilePaths, ...missingIdentifiers, ...missingInAnchor, ...missingProperInRepo])
        ),
        requiresFreshness: requiresFreshness || hasExternalMarker,
      };
    }

    return {
      decision: 'HIT',
      reason: 'OK',
      topConfidence: Math.max(maxCosine, maxTier3Cosine),
      entityCoverage,
      missingInternalEntities: [],
      requiresFreshness: false,
    };
  }

  if (requiresFreshness && tier3Relevant) {
    return {
      decision: 'HIT',
      reason: 'OK',
      topConfidence: maxCosine,
      entityCoverage,
      missingInternalEntities: [],
      requiresFreshness: false,
    };
  }

  // 4. External / freshness misses -> FALLBACK_REQUIRED
  if (
    requiresFreshness &&
    (maxCosine < cfg.externalFreshCosineFloor || missingVersions.length > 0 || maxBm25 < 4.0)
  ) {
    return {
      decision: 'FALLBACK_REQUIRED',
      reason: 'EXTERNAL_STALE_OR_MISS',
      topConfidence: maxCosine,
      entityCoverage,
      missingInternalEntities: [],
      requiresFreshness: true,
    };
  }

  // 5. Low-confidence floor when no channel has solid evidence
  if (maxCosine < cfg.minLocalCosine && maxBm25 < 2.0 && proseCoverage < 0.35) {
    const wantsFallback = hasExternalMarker;
    return {
      decision: wantsFallback ? 'FALLBACK_REQUIRED' : 'ABSTAIN',
      reason: wantsFallback ? 'EXTERNAL_STALE_OR_MISS' : 'NO_EVIDENCE',
      topConfidence: maxCosine,
      entityCoverage,
      missingInternalEntities: [...missingFilePaths, ...missingIdentifiers],
      requiresFreshness: hasExternalMarker,
    };
  }

  return {
    decision: 'HIT',
    reason: 'OK',
    topConfidence: maxCosine,
    entityCoverage,
    missingInternalEntities: [],
    requiresFreshness: false,
  };
}

export interface FallbackRetrieveResult extends HybridRetrieveResult {
  readonly fallbackTriggered: boolean;
  readonly fetchedUrls: readonly string[];
  readonly ingestedCount: number;
  readonly fallbackErrors: readonly string[];
}

export class HybridRetriever {
  private readonly store: RagStore;
  private readonly embedder: EmbeddingProvider;
  private readonly reranker: RerankerProvider;
  private readonly cfg: Required<HybridRetrieverConfig>;
  private readonly webFetcher?: WebFetcherProvider;
  private readonly tier3Ingestor: Tier3CacheIngestor;

  constructor(
    store: RagStore,
    embedder: EmbeddingProvider,
    reranker: RerankerProvider = new NoopReranker(),
    config: HybridRetrieverConfig = {},
    webFetcher?: WebFetcherProvider
  ) {
    this.store = store;
    this.embedder = embedder;
    this.reranker = reranker;
    this.cfg = { ...DEFAULT_CONFIG, ...config };
    this.webFetcher = webFetcher;
    this.tier3Ingestor = new Tier3CacheIngestor(store, embedder);
  }

  async retrieve(
    query: string,
    options: {
      readonly tiers?: readonly TrustTier[];
      readonly nowMs?: number;
      readonly topK?: number;
      readonly postFallback?: boolean;
    } = {}
  ): Promise<HybridRetrieveResult> {
    const start = performance.now();
    const nowMs = options.nowMs ?? Date.now();
    const topK = options.topK ?? this.cfg.topKParents;

    // 1. Parallel lexical (FTS5 BM25) + dense exact cosine recall
    const qVec = await this.embedder.embed(query);
    const denseHits = this.store.searchDense(qVec, {
      limit: this.cfg.channelPoolSize,
      tiers: options.tiers,
      nowMs,
    });
    const bm25Hits = this.store.searchBm25(query, {
      limit: this.cfg.channelPoolSize,
      tiers: options.tiers,
      nowMs,
    });

    // 2. Collapse channels to parent_id before ranking, preserving top chunk per parent
    const byParent = new Map<number, ParentAggregate>();

    const ensureParentAgg = (hit: VectorSearchHit | Bm25SearchHit): ParentAggregate => {
      let agg = byParent.get(hit.parentId);
      if (!agg) {
        agg = {
          parentId: hit.parentId,
          docId: hit.docId,
          tier: hit.tier,
          authorityRank: hit.authorityRank,
          canonicalUri: hit.canonicalUri,
          headingPath: hit.headingPath,
          version: hit.version,
          representativeChunkId: hit.chunkId,
          indexedText: hit.indexedText,
          denseRank: null,
          denseScore: 0,
          bm25Rank: null,
          bm25Score: null,
          graphRank: null,
          graphHopBoost: 0,
        };
        byParent.set(hit.parentId, agg);
      }
      return agg;
    };

    const denseParentOrder: number[] = [];
    for (const h of denseHits) {
      const agg = ensureParentAgg(h);
      if (agg.denseRank === null) {
        denseParentOrder.push(h.parentId);
        agg.denseRank = denseParentOrder.length;
        agg.denseScore = h.score;
        agg.representativeChunkId = h.chunkId;
        agg.indexedText = h.indexedText;
      }
    }

    const bm25ParentOrder: number[] = [];
    for (const h of bm25Hits) {
      const agg = ensureParentAgg(h);
      if (agg.bm25Rank === null) {
        bm25ParentOrder.push(h.parentId);
        agg.bm25Rank = bm25ParentOrder.length;
        agg.bm25Score = h.bm25Score;
      }
    }

    // 3. True 1-hop graph candidate injection seeded from top lexical + dense anchors
    const seedDocIds: number[] = [];
    const seedParentIds: number[] = [];
    const seenSeedDocs = new Set<number>();

    const interleavedSeeds = [
      ...bm25ParentOrder.slice(0, this.cfg.seedAnchors),
      ...denseParentOrder.slice(0, this.cfg.seedAnchors),
    ];

    for (const pId of interleavedSeeds) {
      const agg = byParent.get(pId);
      if (!agg) continue;
      seedParentIds.push(pId);
      if (!seenSeedDocs.has(agg.docId)) {
        seenSeedDocs.add(agg.docId);
        seedDocIds.push(agg.docId);
      }
      if (seenSeedDocs.size >= this.cfg.seedAnchors) break;
    }

    let graphInjectedCount = 0;
    const seedNodes = this.store.getSeedNodesForResults(seedDocIds, seedParentIds);
    if (seedNodes.length > 0) {
      const edges = this.store.getGraphNeighbors(seedNodes, 1);
      const seedSet = new Set(seedNodes);
      const neighborPriority = new Map<string, number>();

      for (const e of edges) {
        const target = seedSet.has(e.sourceId) ? e.targetId : e.sourceId;
        if (seedSet.has(target)) continue;
        // Skip unresolved external pkg: nodes
        if (target.startsWith('pkg:')) continue;
        const score = e.weight * edgePriority(e.edgeType);
        const prev = neighborPriority.get(target) ?? 0;
        if (score > prev) {
          neighborPriority.set(target, score);
        }
      }

      const rankedNodeIds = [...neighborPriority.entries()]
        .sort((a, b) => b[1] - a[1] || a[0].localeCompare(b[0]))
        .slice(0, this.cfg.graphNeighborLimit)
        .map(([id]) => id);

      const neighborChunks = this.store.getRepresentativeChunksByNodeIds(rankedNodeIds, {
        limit: this.cfg.graphNeighborLimit,
        tiers: options.tiers,
        nowMs,
      });

      let gRank = 0;
      for (const nc of neighborChunks) {
        gRank++;
        const hadParent = byParent.has(nc.parentId);
        const agg = ensureParentAgg(nc);
        if (!hadParent) graphInjectedCount++;
        if (agg.graphRank === null) {
          agg.graphRank = gRank;
          agg.graphHopBoost = 1.0 / (1 + gRank);
        }
      }
    }

    // 4. Parent-level RRF fusion across all 3 channels
    const candidates: RetrievalCandidate[] = [];
    const k = this.cfg.rrfK;

    for (const agg of byParent.values()) {
      const rDense = agg.denseRank !== null ? this.cfg.denseWeight / (k + agg.denseRank) : 0;
      const rBm25 = agg.bm25Rank !== null ? this.cfg.bm25Weight / (k + agg.bm25Rank) : 0;
      const rGraph = agg.graphRank !== null ? this.cfg.graphWeight / (k + agg.graphRank) : 0;
      const rrfScore = rDense + rBm25 + rGraph;

      candidates.push({
        chunkId: agg.representativeChunkId,
        parentId: agg.parentId,
        docId: agg.docId,
        tier: agg.tier,
        authorityRank: agg.authorityRank,
        canonicalUri: agg.canonicalUri,
        headingPath: agg.headingPath,
        version: agg.version,
        indexedText: agg.indexedText,
        rrfScore,
        denseScore: agg.denseScore,
        bm25Rank: agg.bm25Rank,
        graphHopBoost: agg.graphHopBoost,
      });
    }

    candidates.sort(
      (a, b) =>
        b.rrfScore - a.rrfScore ||
        b.authorityRank - a.authorityRank ||
        a.parentId - b.parentId
    );

    // 5. Optional RerankerProvider pass (NoopReranker in Phase 1-2 baseline)
    const rerankPool = candidates.slice(0, this.reranker.maxCandidates);
    const reranked = await this.reranker.rerank(query, rerankPool, {
      topK: rerankPool.length,
      timeoutMs: 5000,
    });
    const rerankScoreByChunk = new Map(reranked.map((r) => [r.chunkId, r.relevanceScore]));

    const orderedCandidates = [...rerankPool].sort((a, b) => {
      const sa = rerankScoreByChunk.get(a.chunkId) ?? a.rrfScore;
      const sb = rerankScoreByChunk.get(b.chunkId) ?? b.rrfScore;
      return sb - sa || b.authorityRank - a.authorityRank || a.parentId - b.parentId;
    });

    // 6. Per-doc diversity cap before top-K cutoff
    const selected: RetrievalCandidate[] = [];
    const docCounts = new Map<number, number>();
    const overflow: RetrievalCandidate[] = [];

    for (const cand of orderedCandidates) {
      const count = docCounts.get(cand.docId) ?? 0;
      if (count < this.cfg.maxParentsPerDoc) {
        selected.push(cand);
        docCounts.set(cand.docId, count + 1);
        if (selected.length >= topK) break;
      } else {
        overflow.push(cand);
      }
    }

    // Backfill only if corpus has fewer distinct docs than topK
    for (const cand of overflow) {
      if (selected.length >= topK) break;
      selected.push(cand);
    }

    // 7. Parent expansion
    const parentRecords = this.store.getParentsByIds(selected.map((s) => s.parentId), nowMs);
    const parentById = new Map(parentRecords.map((p) => [p.parentId, p]));

    const results: RetrievedParentItem[] = [];
    for (const cand of selected) {
      const parent = parentById.get(cand.parentId);
      if (!parent) continue;
      const agg = byParent.get(cand.parentId);
      results.push({
        parent,
        rrfScore: cand.rrfScore,
        rerankScore: rerankScoreByChunk.get(cand.chunkId) ?? cand.rrfScore,
        denseScore: cand.denseScore,
        bm25Score: agg?.bm25Score ?? null,
        graphHopBoost: cand.graphHopBoost,
      });
    }

    // 8. Pre-fusion ConfidenceGate decision
    const gate = evaluateConfidenceGate(
      query,
      this.store,
      denseHits,
      bm25Hits,
      results,
      this.cfg,
      options.postFallback ?? false
    );

    return {
      gate,
      results,
      candidatesEvaluated: candidates.length,
      graphInjectedCount,
      latencyMs: Number((performance.now() - start).toFixed(2)),
    };
  }

  /**
   * Confidence-gated hybrid retrieval with web fallback:
   *  - HIT: returns immediately with zero external network calls
   *  - ABSTAIN: fails closed immediately with zero external network calls
   *  - FALLBACK_REQUIRED: searches, safely fetches & sanitizes pages, ingests into Tier 3, and re-retrieves once.
   */
  async retrieveWithFallback(
    query: string,
    options: {
      readonly tiers?: readonly TrustTier[];
      readonly nowMs?: number;
      readonly topK?: number;
      readonly maxSearchResults?: number;
      readonly maxFetchPages?: number;
      readonly maxBytes?: number;
      readonly timeoutMs?: number;
      readonly signal?: AbortSignal;
    } = {}
  ): Promise<FallbackRetrieveResult> {
    const initial = await this.retrieve(query, {
      tiers: options.tiers,
      nowMs: options.nowMs,
      topK: options.topK,
    });

    if (initial.gate.decision !== 'FALLBACK_REQUIRED' || !this.webFetcher) {
      return {
        ...initial,
        fallbackTriggered: false,
        fetchedUrls: [],
        ingestedCount: 0,
        fallbackErrors: [],
      };
    }

    const nowMs = options.nowMs ?? Date.now();
    const maxSearch = options.maxSearchResults ?? 5;
    const maxFetch = options.maxFetchPages ?? 3;
    const maxBytes = options.maxBytes ?? DEFAULT_MAX_BYTES;
    const timeoutMs = options.timeoutMs ?? DEFAULT_TOTAL_TIMEOUT_MS;

    const fetchedUrls: string[] = [];
    const fallbackErrors: string[] = [];
    let ingestedCount = 0;

    try {
      const searchHits = await this.webFetcher.search(query, {
        limit: maxSearch,
        signal: options.signal,
      });

      for (const hit of searchHits.slice(0, maxFetch)) {
        try {
          const page = await this.webFetcher.fetchPage(hit.url, {
            maxBytes,
            timeoutMs,
            signal: options.signal,
          });
          fetchedUrls.push(page.canonicalUrl);
          const ing = await this.tier3Ingestor.ingestPage(page, nowMs);
          if (ing.status === 'ingested') {
            ingestedCount++;
          }
        } catch (err) {
          fallbackErrors.push(`${hit.url}: ${err instanceof Error ? err.message : String(err)}`);
        }
      }
    } catch (err) {
      fallbackErrors.push(err instanceof Error ? err.message : String(err));
    }

    const finalRes = await this.retrieve(query, {
      tiers: options.tiers ?? [1, 2, 3],
      nowMs,
      topK: options.topK,
      postFallback: true,
    });

    const guardedGate: ConfidenceGateResult =
      finalRes.gate.decision === 'FALLBACK_REQUIRED'
        ? { ...finalRes.gate, decision: 'ABSTAIN', reason: 'NO_EVIDENCE' }
        : finalRes.gate;

    return {
      ...finalRes,
      gate: guardedGate,
      fallbackTriggered: true,
      fetchedUrls,
      ingestedCount,
      fallbackErrors,
    };
  }
}
