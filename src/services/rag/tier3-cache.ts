import type {
  DocumentUpsertInput,
  EmbeddingProvider,
  ParentSectionInput,
  SanitizedWebPage,
} from '../../types/rag-providers';
import { chunkMarkdownFile } from './chunker';
import { RagStore } from './rag-store';

export interface Tier3CacheOptions {
  readonly authorityRank?: number;
  readonly maxSimhashDistance?: number;
  readonly maxTier3Docs?: number;
}

export interface Tier3IngestResult {
  readonly status: 'ingested' | 'skipped_unchanged' | 'rejected_duplicate' | 'rejected_empty';
  readonly docId?: number;
  readonly chunkCount: number;
  readonly duplicateOf?: string;
  readonly simhashDistance?: number;
  readonly purgedExpired: number;
  readonly evictedForCap: number;
}

export class Tier3CacheIngestor {
  private readonly store: RagStore;
  private readonly embedder: EmbeddingProvider;
  private readonly authorityRank: number;
  private readonly maxSimhashDistance: number;
  private readonly maxTier3Docs: number;

  constructor(store: RagStore, embedder: EmbeddingProvider, options: Tier3CacheOptions = {}) {
    const rank = options.authorityRank ?? 20;
    if (rank < 1 || rank > 30) {
      throw new Error(`Tier 3 authorityRank must stay in [1, 30]; got ${rank}`);
    }
    this.store = store;
    this.embedder = embedder;
    this.authorityRank = rank;
    this.maxSimhashDistance = options.maxSimhashDistance ?? 3;
    this.maxTier3Docs = options.maxTier3Docs ?? 500;
  }

  async ingestPage(page: SanitizedWebPage, nowMs: number = Date.now()): Promise<Tier3IngestResult> {
    if (page.markdown.trim().length < 20) {
      return { status: 'rejected_empty', chunkCount: 0, purgedExpired: 0, evictedForCap: 0 };
    }

    this.store.verifyOrInitModelMeta(this.embedder.pin);

    // 1. O(1) unchanged URL+hash skip
    const existingHash = this.store.getDocumentHash(3, page.canonicalUrl);
    if (existingHash === page.contentHash) {
      return { status: 'skipped_unchanged', chunkCount: 0, purgedExpired: 0, evictedForCap: 0 };
    }

    // 2. SimHash near-duplicate rejection across active non-expired Tier 3 docs (Hamming <= 3)
    const dup = this.store.hasNearDuplicateTier3(page.simhash64, this.maxSimhashDistance, nowMs);
    if (dup.duplicate && dup.matchedUri !== page.canonicalUrl) {
      return {
        status: 'rejected_duplicate',
        chunkCount: 0,
        duplicateOf: dup.matchedUri,
        simhashDistance: dup.distance,
        purgedExpired: 0,
        evictedForCap: 0,
      };
    }

    // 3. WordPiece-bounded parent-child Markdown chunking (isolated from Tier 1/2 graph edges)
    const countTokens = (t: string): number => this.embedder.countWordPieces(t);
    const chunked = chunkMarkdownFile(page.canonicalUrl, page.markdown, {
      tier: 3,
      sourceKind: 'web',
      version: 'live',
      countTokens,
    });

    const embeddedParents: ParentSectionInput[] = [];
    for (const parent of chunked.parents) {
      const embeddedChildren = [];
      for (const child of parent.children) {
        const vec = await this.embedder.embed(child.indexedText);
        embeddedChildren.push({
          ...child,
          embedding: vec,
        });
      }
      embeddedParents.push({
        sectionKey: parent.sectionKey,
        headingPath: parent.headingPath,
        startLine: parent.startLine,
        endLine: parent.endLine,
        tokenCount: parent.tokenCount,
        content: parent.content,
        children: embeddedChildren,
      });
    }

    const ttlMs = Math.max(60_000, page.ttlSeconds * 1000);
    const expiresAt = page.fetchedAt + ttlMs;

    const doc: DocumentUpsertInput = {
      tier: 3,
      authorityRank: this.authorityRank,
      canonicalUri: page.canonicalUrl,
      sourceKind: 'web',
      title: page.title || chunked.title,
      version: 'live',
      contentHash: page.contentHash,
      simhash64: page.simhash64,
      updatedAt: nowMs,
      expiresAt,
      parents: embeddedParents,
      nodes: chunked.nodes,
      edges: chunked.edges,
    };

    const upserted = this.store.upsertDocument(doc);
    const sweep = this.store.enforceTier3Cap(this.maxTier3Docs, nowMs);

    return {
      status: upserted.skipped ? 'skipped_unchanged' : 'ingested',
      docId: upserted.docId,
      chunkCount: upserted.chunkCount,
      purgedExpired: sweep.expiredPurged,
      evictedForCap: sweep.evictedForCap,
    };
  }
}
