import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import type { EmbeddingProvider } from '../src/types/rag-providers';
import {
  EMBED_DIMS,
  RagStore,
  buildFtsMatchQuery,
  l2Normalize,
} from '../src/services/rag/rag-store';
import { HybridRetriever, NoopReranker } from '../src/services/rag/hybrid-retriever';

function makeNormalizedVector(seed: number): Float32Array {
  const vec = new Float32Array(EMBED_DIMS);
  for (let i = 0; i < EMBED_DIMS; i++) {
    vec[i] = Math.sin(seed * (i + 1) * 0.137) + Math.cos((seed + i) * 0.071);
  }
  return l2Normalize(vec);
}

function makeMockEmbeddingProvider(fixedVecBySubstr?: Record<string, number>): EmbeddingProvider {
  return {
    pin: {
      modelId: 'Xenova/all-MiniLM-L6-v2',
      revision: '751bff37182d3f1213fa05d7196b954e230abad9',
      onnxSha256: 'afdb6f1a0e45b715d0bb9b11772f032c399babd23bfc31fed1c170afc848bdb1',
      dimensions: EMBED_DIMS,
      maxWordpieces: 256,
    },
    countWordPieces(text: string): number {
      return Math.max(1, text.split(/\s+/).filter(Boolean).length);
    },
    async embed(text: string): Promise<Float32Array> {
      if (fixedVecBySubstr) {
        for (const [k, seed] of Object.entries(fixedVecBySubstr)) {
          if (text.includes(k)) return makeNormalizedVector(seed);
        }
      }
      let hash = 2166136261;
      for (let i = 0; i < text.length; i++) {
        hash ^= text.charCodeAt(i);
        hash = Math.imul(hash, 16777619);
      }
      return makeNormalizedVector((hash >>> 0) % 10000);
    },
  };
}

describe('Phase 2 HybridRetriever & ConfidenceGate', () => {
  let tmpDir: string;
  let store: RagStore;

  beforeEach(() => {
    tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'ase-rag-p2-'));
    store = new RagStore(path.join(tmpDir, 'rag.db'));
  });

  afterEach(() => {
    store.close();
    fs.rmSync(tmpDir, { recursive: true, force: true });
  });

  it('FTS5 sanitizer quotes operators/punctuation safely and expands camelCase/snake_case symbols', () => {
    const q1 = buildFtsMatchQuery('AuthMiddleware NOT foo-bar/baz:qux.ts FILE_TOO_LARGE');
    expect(q1).toContain('"auth"');
    expect(q1).toContain('"middleware"');
    expect(q1).toContain('"file_too_large"');
    expect(q1).toContain('"file"');
    expect(q1).toContain('"too"');
    expect(q1).toContain('"large"');
    // "NOT" stripped as stopword or safely quoted — never bare NOT operator
    expect(q1).not.toMatch(/\bNOT\b/);
    // All tokens joined with OR and wrapped in quotes
    for (const part of q1.split(' OR ')) {
      expect(part.startsWith('"') && part.endsWith('"')).toBe(true);
    }
  });

  it('injects true 1-hop graph neighbor parents even when absent from top-50 dense/BM25', async () => {
    const provider = makeMockEmbeddingProvider({
      anchorTarget: 10,
      'anchorTarget query': 10,
    });
    store.verifyOrInitModelMeta(provider.pin);

    // Doc A matches query directly; Doc B has ZERO lexical overlap with query & orthogonal vector,
    // connected ONLY via rag_edges (B IMPORTS A).
    store.upsertDocument({
      tier: 1,
      authorityRank: 100,
      canonicalUri: 'src/a-core.ts',
      sourceKind: 'code',
      title: 'a-core.ts',
      version: 'HEAD',
      contentHash: 'ha',
      updatedAt: Date.now(),
      expiresAt: null,
      parents: [
        {
          sectionKey: 'core',
          headingPath: 'src/a-core.ts > core',
          startLine: 1,
          endLine: 5,
          tokenCount: 15,
          content: 'export function anchorTarget() { return 1; }',
          children: [
            {
              chunkIndex: 0,
              metadataPrefix: '[T1|code|HEAD] src/a-core.ts',
              bodyText: 'export function anchorTarget() { return 1; }',
              indexedText: '[T1|code|HEAD] src/a-core.ts\nexport function anchorTarget() { return 1; }',
              symbolTokens: 'anchor target anchortarget',
              wordpieceCount: 12,
              embedding: makeNormalizedVector(10),
            },
          ],
        },
      ],
      nodes: [{ nodeId: 'file:src/a-core.ts', nodeType: 'file', label: 'src/a-core.ts' }],
      edges: [],
    });

    store.upsertDocument({
      tier: 1,
      authorityRank: 100,
      canonicalUri: 'src/b-consumer.ts',
      sourceKind: 'code',
      title: 'b-consumer.ts',
      version: 'HEAD',
      contentHash: 'hb',
      updatedAt: Date.now(),
      expiresAt: null,
      parents: [
        {
          sectionKey: 'consumer',
          headingPath: 'src/b-consumer.ts > consumer',
          startLine: 1,
          endLine: 5,
          tokenCount: 15,
          content: 'export function unrelatedConsumerName() { return 2; }',
          children: [
            {
              chunkIndex: 0,
              metadataPrefix: '[T1|code|HEAD] src/b-consumer.ts',
              bodyText: 'export function unrelatedConsumerName() { return 2; }',
              indexedText: '[T1|code|HEAD] src/b-consumer.ts\nexport function unrelatedConsumerName() { return 2; }',
              symbolTokens: 'unrelated consumer name',
              wordpieceCount: 12,
              embedding: makeNormalizedVector(5555),
            },
          ],
        },
      ],
      nodes: [{ nodeId: 'file:src/b-consumer.ts', nodeType: 'file', label: 'src/b-consumer.ts' }],
      edges: [
        {
          sourceId: 'file:src/b-consumer.ts',
          targetId: 'file:src/a-core.ts',
          edgeType: 'IMPORTS',
          weight: 1.0,
        },
      ],
    });

    // Restrict dense+BM25 pools to limit 1? Keep channelPoolSize=1? Wait: even with orthogonal vector,
    // check that graphInjectedCount > 0 and b-consumer.ts is surfaced via 1-hop edge!
    const retriever = new HybridRetriever(store, provider, new NoopReranker(), {
      channelPoolSize: 1,
      seedAnchors: 2,
      graphNeighborLimit: 10,
      topKParents: 5,
    });

    const res = await retriever.retrieve('anchorTarget query');
    expect(res.graphInjectedCount).toBeGreaterThanOrEqual(1);
    const uris = res.results.map((r) => r.parent.canonicalUri);
    expect(uris).toContain('src/a-core.ts');
    expect(uris).toContain('src/b-consumer.ts');
  });

  it('deduplicates child chunks to parent_id and enforces maxParentsPerDoc diversity cap', async () => {
    const provider = makeMockEmbeddingProvider({ 'same target': 77 });
    store.verifyOrInitModelMeta(provider.pin);

    // Long Doc 1 has 4 parents (each with 2 chunks) all matching seed 77
    const doc1Parents = Array.from({ length: 4 }, (_, pIdx) => ({
      sectionKey: `sec-${pIdx}`,
      headingPath: `src/long.ts > sec-${pIdx}`,
      startLine: pIdx * 10 + 1,
      endLine: pIdx * 10 + 8,
      tokenCount: 20,
      content: `section ${pIdx} same target body`,
      children: [0, 1].map((cIdx) => ({
        chunkIndex: cIdx,
        metadataPrefix: '[T1|code|HEAD] src/long.ts',
        bodyText: `section ${pIdx} chunk ${cIdx} same target body`,
        indexedText: `[T1|code|HEAD] src/long.ts\nsection ${pIdx} chunk ${cIdx} same target body`,
        symbolTokens: 'same target',
        wordpieceCount: 10,
        embedding: makeNormalizedVector(77),
      })),
    }));

    store.upsertDocument({
      tier: 1,
      authorityRank: 100,
      canonicalUri: 'src/long.ts',
      sourceKind: 'code',
      title: 'long.ts',
      version: 'HEAD',
      contentHash: 'h-long',
      updatedAt: Date.now(),
      expiresAt: null,
      parents: doc1Parents,
      nodes: [{ nodeId: 'file:src/long.ts', nodeType: 'file', label: 'src/long.ts' }],
      edges: [],
    });

    // Doc 2 & Doc 3 each have 1 parent slightly further away
    for (const name of ['src/other1.ts', 'src/other2.ts']) {
      store.upsertDocument({
        tier: 1,
        authorityRank: 100,
        canonicalUri: name,
        sourceKind: 'code',
        title: name,
        version: 'HEAD',
        contentHash: `h-${name}`,
        updatedAt: Date.now(),
        expiresAt: null,
        parents: [
          {
            sectionKey: 'p0',
            headingPath: name,
            startLine: 1,
            endLine: 5,
            tokenCount: 15,
            content: 'same target complementary',
            children: [
              {
                chunkIndex: 0,
                metadataPrefix: `[T1|code|HEAD] ${name}`,
                bodyText: 'same target complementary',
                indexedText: `[T1|code|HEAD] ${name}\nsame target complementary`,
                symbolTokens: 'same target complementary',
                wordpieceCount: 8,
                embedding: makeNormalizedVector(77),
              },
            ],
          },
        ],
        nodes: [{ nodeId: `file:${name}`, nodeType: 'file', label: name }],
        edges: [],
      });
    }

    const retriever = new HybridRetriever(store, provider, new NoopReranker(), {
      maxParentsPerDoc: 1,
      topKParents: 3,
    });

    const res = await retriever.retrieve('same target');
    expect(res.results).toHaveLength(3);
    const uniqueUris = new Set(res.results.map((r) => r.parent.canonicalUri));
    expect(uniqueUris.size).toBe(3);
  });

  it('separates internal entity misses (ABSTAIN) from external freshness misses (FALLBACK_REQUIRED)', async () => {
    const provider = makeMockEmbeddingProvider();
    store.verifyOrInitModelMeta(provider.pin);

    store.upsertDocument({
      tier: 1,
      authorityRank: 100,
      canonicalUri: 'src/utils/context-optimizer.js',
      sourceKind: 'code',
      title: 'context-optimizer.js',
      version: 'HEAD',
      contentHash: 'h-co',
      updatedAt: Date.now(),
      expiresAt: null,
      parents: [
        {
          sectionKey: 'main',
          headingPath: 'src/utils/context-optimizer.js',
          startLine: 1,
          endLine: 5,
          tokenCount: 20,
          content: 'class ContextOptimizer {}',
          children: [
            {
              chunkIndex: 0,
              metadataPrefix: '[T1|code|HEAD] context-optimizer.js',
              bodyText: 'class ContextOptimizer {}',
              indexedText: '[T1|code|HEAD] context-optimizer.js\nclass ContextOptimizer {}',
              symbolTokens: 'context optimizer contextoptimizer',
              wordpieceCount: 10,
              embedding: makeNormalizedVector(3),
            },
          ],
        },
      ],
      nodes: [
        {
          nodeId: 'file:src/utils/context-optimizer.js',
          nodeType: 'file',
          label: 'src/utils/context-optimizer.js',
        },
      ],
      edges: [],
    });

    const retriever = new HybridRetriever(store, provider, new NoopReranker());

    // Internal missing path -> ABSTAIN (never fall back to web search)
    const internalMiss = await retriever.retrieve(
      'Where is src/services/context-optimizer.js defined in this repository?'
    );
    expect(internalMiss.gate.decision).toBe('ABSTAIN');
    expect(internalMiss.gate.reason).toBe('INTERNAL_ENTITY_MISSING');

    // External freshness query -> FALLBACK_REQUIRED
    const externalMiss = await retriever.retrieve(
      'What breaking API changes were introduced in Vitest 4.0 browser mode?'
    );
    expect(externalMiss.gate.decision).toBe('FALLBACK_REQUIRED');
    expect(externalMiss.gate.reason).toBe('EXTERNAL_STALE_OR_MISS');
  });
});
