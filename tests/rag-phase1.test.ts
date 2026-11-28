import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import * as fs from 'fs';
import * as fsp from 'fs/promises';
import * as os from 'os';
import * as path from 'path';
import type { EmbeddingProvider } from '../src/types/rag-providers';
import {
  EMBED_DIMS,
  MAX_CHILD_WORDPIECES,
  RagStore,
  buildFtsMatchQuery,
  l2Normalize,
} from '../src/services/rag/rag-store';
import {
  chunkCodeFile,
  chunkMarkdownFile,
  extractSymbolTokens,
  sliceParentToChildren,
} from '../src/services/rag/chunker';
import { Tier1Indexer } from '../src/services/rag/tier1-indexer';

function makeNormalizedVector(seed: number): Float32Array {
  const vec = new Float32Array(EMBED_DIMS);
  for (let i = 0; i < EMBED_DIMS; i++) {
    vec[i] = Math.sin(seed * (i + 1) * 0.137) + Math.cos((seed + i) * 0.071);
  }
  return l2Normalize(vec);
}

/** Deterministic local WordPiece-like tokenizer & embedder for fast unit tests. */
function makeMockEmbeddingProvider(): EmbeddingProvider {
  return {
    pin: {
      modelId: 'Xenova/all-MiniLM-L6-v2',
      revision: '751bff37182d3f1213fa05d7196b954e230abad9',
      onnxSha256: 'afdb6f1a0e45b715d0bb9b11772f032c399babd23bfc31fed1c170afc848bdb1',
      dimensions: EMBED_DIMS,
      maxWordpieces: 256,
    },
    countWordPieces(text: string): number {
      if (!text.trim()) return 0;
      // Approximate subword fragmentation: camelCase/snake_case/punctuation add subwords.
      const subwords = text
        .replace(/([a-z0-9])([A-Z])/g, '$1 $2')
        .split(/[\s_./:`'"()[\]{}<>,;!?-]+/)
        .filter(Boolean);
      return Math.max(1, subwords.length);
    },
    async embed(text: string): Promise<Float32Array> {
      let hash = 2166136261;
      for (let i = 0; i < text.length; i++) {
        hash ^= text.charCodeAt(i);
        hash = Math.imul(hash, 16777619);
      }
      return makeNormalizedVector((hash >>> 0) % 10000);
    },
  };
}

describe('Phase 1 SQLite-Native RAG Store & Chunker', () => {
  let tmpDir: string;
  let store: RagStore;

  beforeEach(() => {
    tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'ase-rag-phase1-'));
    store = new RagStore(path.join(tmpDir, 'rag.db'));
  });

  afterEach(() => {
    store.close();
    fs.rmSync(tmpDir, { recursive: true, force: true });
  });

  it('enforces WAL mode, foreign_keys, busy_timeout=5000, and schema_migrations', () => {
    const mode = store.rawDb.pragma('journal_mode', { simple: true });
    const fk = store.rawDb.pragma('foreign_keys', { simple: true });
    const timeout = store.rawDb.pragma('busy_timeout', { simple: true });
    const migrations = store.rawDb
      .prepare<[], { version: number }>('SELECT version FROM schema_migrations')
      .all();

    expect(mode).toBe('wal');
    expect(fk).toBe(1);
    expect(timeout).toBe(5000);
    expect(migrations.map((m) => m.version)).toEqual([1, 2, 3]);
  });

  it('enforces DDL trust-isolation CHECK invariants on rag_documents and rag_chunks', () => {
    const vec = makeNormalizedVector(42);
    const validVecBuf = Buffer.from(vec.buffer, vec.byteOffset, vec.byteLength);

    // 1. Tier 3 cannot claim Tier 1 authority_rank (>= 70)
    expect(() =>
      store.rawDb
        .prepare(
          `INSERT INTO rag_documents
           (tier, authority_rank, canonical_uri, source_kind, title, version, content_hash, updated_at, expires_at)
           VALUES (3, 95, 'https://evil.example/a', 'web', 'Evil', 'live', 'h1', 1000, 999999)`
        )
        .run()
    ).toThrow();

    // 2. Tier 3 cannot omit expires_at
    expect(() =>
      store.rawDb
        .prepare(
          `INSERT INTO rag_documents
           (tier, authority_rank, canonical_uri, source_kind, title, version, content_hash, updated_at, expires_at)
           VALUES (3, 20, 'https://evil.example/b', 'web', 'NoTTL', 'live', 'h2', 1000, NULL)`
        )
        .run()
    ).toThrow();

    // 3. Tier 1 cannot carry expires_at
    expect(() =>
      store.rawDb
        .prepare(
          `INSERT INTO rag_documents
           (tier, authority_rank, canonical_uri, source_kind, title, version, content_hash, updated_at, expires_at)
           VALUES (1, 100, 'src/a.ts', 'code', 'A', 'HEAD', 'h3', 1000, 999999)`
        )
        .run()
    ).toThrow();

    // Insert valid Tier 1 doc + parent to test rag_chunks CHECK constraints
    const docId = Number(
      store.rawDb
        .prepare(
          `INSERT INTO rag_documents
           (tier, authority_rank, canonical_uri, source_kind, title, version, content_hash, updated_at, expires_at)
           VALUES (1, 100, 'src/valid.ts', 'code', 'valid.ts', 'HEAD', 'h4', 1000, NULL)`
        )
        .run().lastInsertRowid
    );
    const parentId = Number(
      store.rawDb
        .prepare(
          `INSERT INTO rag_parents (doc_id, section_key, heading_path, start_line, end_line, token_count, content)
           VALUES (?, 'main', 'src/valid.ts > main', 1, 10, 20, 'function main() {}')`
        )
        .run(docId).lastInsertRowid
    );

    // 4. rag_chunks rejects wordpiece_count > 200
    expect(() =>
      store.rawDb
        .prepare(
          `INSERT INTO rag_chunks
           (doc_id, parent_id, chunk_index, tier, authority_rank, version, expires_at,
            metadata_prefix, body_text, indexed_text, symbol_tokens, wordpiece_count, embedding)
           VALUES (?, ?, 0, 1, 100, 'HEAD', NULL, '[T1]', 'body', 'body', 'body', 201, ?)`
        )
        .run(docId, parentId, validVecBuf)
    ).toThrow();

    // 5. rag_chunks rejects embedding length != 1536 bytes
    expect(() =>
      store.rawDb
        .prepare(
          `INSERT INTO rag_chunks
           (doc_id, parent_id, chunk_index, tier, authority_rank, version, expires_at,
            metadata_prefix, body_text, indexed_text, symbol_tokens, wordpiece_count, embedding)
           VALUES (?, ?, 0, 1, 100, 'HEAD', NULL, '[T1]', 'body', 'body', 'body', 10, ?)`
        )
        .run(docId, parentId, Buffer.alloc(16))
    ).toThrow();
  });

  it('supports FTS5 rebuild without missing-column errors and splits symbols cleanly under unicode61', () => {
    const provider = makeMockEmbeddingProvider();
    store.verifyOrInitModelMeta(provider.pin);

    const vec = makeNormalizedVector(7);
    store.upsertDocument({
      tier: 1,
      authorityRank: 100,
      canonicalUri: 'src/services/project-prompt-generator.js',
      sourceKind: 'code',
      title: 'project-prompt-generator.js',
      version: 'HEAD',
      contentHash: 'hash-1',
      updatedAt: Date.now(),
      expiresAt: null,
      parents: [
        {
          sectionKey: 'loadConfig',
          headingPath: 'src/services/project-prompt-generator.js > loadConfig',
          startLine: 1,
          endLine: 15,
          tokenCount: 40,
          content: 'function createToolCallHandler() { throw new ConfigError("FILE_TOO_LARGE"); }',
          children: [
            {
              chunkIndex: 0,
              metadataPrefix: '[T1|code|HEAD] project-prompt-generator.js',
              bodyText: 'Throws ConfigError FILE_TOO_LARGE inside createToolCallHandler. Parsing done.',
              indexedText:
                '[T1|code|HEAD] project-prompt-generator.js\nThrows ConfigError FILE_TOO_LARGE inside createToolCallHandler. Parsing done.',
              symbolTokens: extractSymbolTokens(
                'project-prompt-generator ConfigError FILE_TOO_LARGE createToolCallHandler'
              ),
              wordpieceCount: 18,
              embedding: vec,
            },
          ],
        },
      ],
      nodes: [
        {
          nodeId: 'file:src/services/project-prompt-generator.js',
          nodeType: 'file',
          label: 'src/services/project-prompt-generator.js',
        },
      ],
      edges: [],
    });

    // Patch 1: rebuild must succeed cleanly without no-such-column errors
    expect(() => store.rebuildFts()).not.toThrow();

    // Patch 2: standard unicode61 finds prose word even with trailing period ("done.")
    expect(store.searchBm25('done')).toHaveLength(1);
    // Patch 2: decomposed camelCase / snake_case / kebab-case symbol tokens match cleanly
    expect(store.searchBm25('handler')).toHaveLength(1);
    expect(store.searchBm25('FILE_TOO_LARGE')).toHaveLength(1);
    expect(store.searchBm25('project-prompt-generator')).toHaveLength(1);

    // Ensure FTS5 query sanitizer handles punctuation/operators without syntax throw
    expect(buildFtsMatchQuery('NOT foo* -- bar:baz "quoted"')).not.toThrow;
    expect(() => store.searchBm25('NOT foo* -- bar:baz "quoted"')).not.toThrow();
  });

  it('invalidates in-memory Float32Array cache across separate connections via PRAGMA data_version', () => {
    const dbPath = path.join(tmpDir, 'shared-rag.db');
    const reader = new RagStore(dbPath);
    const writer = new RagStore(dbPath);
    const provider = makeMockEmbeddingProvider();

    try {
      reader.verifyOrInitModelMeta(provider.pin);

      const vecA = makeNormalizedVector(1);
      const vecB = makeNormalizedVector(999);

      writer.upsertDocument({
        tier: 1,
        authorityRank: 100,
        canonicalUri: 'src/a.ts',
        sourceKind: 'code',
        title: 'a.ts',
        version: 'HEAD',
        contentHash: 'ha',
        updatedAt: Date.now(),
        expiresAt: null,
        parents: [
          {
            sectionKey: 'a',
            headingPath: 'src/a.ts',
            startLine: 1,
            endLine: 2,
            tokenCount: 10,
            content: 'export const A = 1;',
            children: [
              {
                chunkIndex: 0,
                metadataPrefix: '[T1|code|HEAD] src/a.ts',
                bodyText: 'export const A = 1;',
                indexedText: '[T1|code|HEAD] src/a.ts\nexport const A = 1;',
                symbolTokens: 'export const',
                wordpieceCount: 8,
                embedding: vecA,
              },
            ],
          },
        ],
        nodes: [{ nodeId: 'file:src/a.ts', nodeType: 'file', label: 'src/a.ts' }],
        edges: [],
      });

      const firstHits = reader.searchDense(vecB, { limit: 5 });
      expect(firstHits).toHaveLength(1);
      expect(firstHits[0].canonicalUri).toBe('src/a.ts');

      // External connection writes doc B; reader must detect data_version bump automatically
      writer.upsertDocument({
        tier: 1,
        authorityRank: 100,
        canonicalUri: 'src/b.ts',
        sourceKind: 'code',
        title: 'b.ts',
        version: 'HEAD',
        contentHash: 'hb',
        updatedAt: Date.now(),
        expiresAt: null,
        parents: [
          {
            sectionKey: 'b',
            headingPath: 'src/b.ts',
            startLine: 1,
            endLine: 2,
            tokenCount: 10,
            content: 'export const B = 2;',
            children: [
              {
                chunkIndex: 0,
                metadataPrefix: '[T1|code|HEAD] src/b.ts',
                bodyText: 'export const B = 2;',
                indexedText: '[T1|code|HEAD] src/b.ts\nexport const B = 2;',
                symbolTokens: 'export const',
                wordpieceCount: 8,
                embedding: vecB,
              },
            ],
          },
        ],
        nodes: [{ nodeId: 'file:src/b.ts', nodeType: 'file', label: 'src/b.ts' }],
        edges: [],
      });

      const secondHits = reader.searchDense(vecB, { limit: 5 });
      expect(secondHits).toHaveLength(2);
      expect(secondHits[0].canonicalUri).toBe('src/b.ts');
      expect(secondHits[0].score).toBeGreaterThan(0.99);
    } finally {
      reader.close();
      writer.close();
    }
  });

  it('joins unified file:<relpath> edges across code and markdown and cascades deletes cleanly', () => {
    const provider = makeMockEmbeddingProvider();
    const countTokens = (t: string): number => provider.countWordPieces(t);
    store.verifyOrInitModelMeta(provider.pin);

    const known = new Set(['src/core/foo.ts', 'docs/adr/0001-foo.md', 'skills/secret-guard/SKILL.md']);

    const codeDoc = chunkCodeFile(
      'src/core/foo.ts',
      `import { bar } from './bar';\nexport function runFoo() { return 42; }\n`,
      { tier: 1, version: 'HEAD', knownRepoFiles: known, countTokens }
    );
    const mdDoc = chunkMarkdownFile(
      'docs/adr/0001-foo.md',
      `# 1. Foo ADR\nSee [Foo implementation](../../src/core/foo.ts) and \`skills/secret-guard/SKILL.md\`.\n`,
      { tier: 1, sourceKind: 'adr', version: 'HEAD', knownRepoFiles: known, countTokens }
    );

    const hydrate = (doc: typeof codeDoc, rank: number, sourceKind: 'code' | 'adr') => ({
      tier: 1 as const,
      authorityRank: rank,
      canonicalUri: doc === codeDoc ? 'src/core/foo.ts' : 'docs/adr/0001-foo.md',
      sourceKind,
      title: doc.title,
      version: 'HEAD',
      contentHash: doc.contentHash,
      updatedAt: Date.now(),
      expiresAt: null,
      parents: doc.parents.map((p) => ({
        ...p,
        children: p.children.map((c) => ({ ...c, embedding: makeNormalizedVector(c.chunkIndex + 1) })),
      })),
      nodes: doc.nodes,
      edges: doc.edges,
    });

    store.upsertDocument(hydrate(codeDoc, 100, 'code'));
    store.upsertDocument(hydrate(mdDoc, 90, 'adr'));

    // Unified node ID file:src/core/foo.ts links both DEFINES (code) and incoming REFERENCES (ADR)
    const neighbors = store.getGraphNeighbors(['file:src/core/foo.ts'], 1);
    expect(neighbors.some((e) => e.edgeType === 'DEFINES')).toBe(true);
    expect(
      neighbors.some(
        (e) =>
          e.edgeType === 'REFERENCES' &&
          e.sourceId === 'file:docs/adr/0001-foo.md' &&
          e.targetId === 'file:src/core/foo.ts'
      )
    ).toBe(true);

    // Deleting ADR cascades rag_nodes + rag_edges via idx_edges_doc cleanly
    expect(store.deleteDocument(1, 'docs/adr/0001-foo.md')).toBe(true);
    const afterDel = store.getGraphNeighbors(['file:src/core/foo.ts'], 1);
    expect(afterDel.some((e) => e.sourceId === 'file:docs/adr/0001-foo.md')).toBe(false);
  });

  it('strictly caps every child chunk at <= 200 tokens and preserves fences/tables in parents', () => {
    const provider = makeMockEmbeddingProvider();
    const countTokens = (t: string): number => provider.countWordPieces(t);

    const adversarialCode = Array.from({ length: 80 }, (_, i) => `const veryLongCamelCaseIdentifierName_${i} = "val_${i}";`).join('\n');
    const children = sliceParentToChildren(
      adversarialCode,
      {
        tier: 1,
        sourceKind: 'code',
        version: 'HEAD',
        canonicalUri: 'src/very/deeply/nested/module/name/for/testing/prefix/truncation.ts',
        headingPath: 'VeryLongClassName > veryLongMethodNameThatMustFit',
      },
      countTokens
    );

    expect(children.length).toBeGreaterThan(1);
    for (const c of children) {
      expect(c.wordpieceCount).toBeLessThanOrEqual(MAX_CHILD_WORDPIECES);
      expect(countTokens(c.indexedText)).toBeLessThanOrEqual(MAX_CHILD_WORDPIECES);
    }

    const md = [
      '# Architecture Guide',
      '',
      '```bash',
      '# Not a markdown heading inside bash fence',
      'echo "hello"',
      '```',
      '',
      '| Tier | Rank | TTL |',
      '| --- | --- | --- |',
      '| 1 | 100 | NULL |',
    ].join('\n');

    const mdChunked = chunkMarkdownFile('docs/guide.md', md, {
      tier: 1,
      sourceKind: 'doc',
      version: 'HEAD',
      countTokens,
    });

    // Fenced bash comment "# Not a markdown heading" must NOT split the section
    expect(mdChunked.parents).toHaveLength(1);
    expect(mdChunked.parents[0].content).toContain('# Not a markdown heading inside bash fence');
    expect(mdChunked.parents[0].content).toContain('| 1 | 100 | NULL |');
  });

  it('Tier1Indexer skips unchanged files and tombstones deleted files', async () => {
    const miniRepo = path.join(tmpDir, 'repo');
    await fsp.mkdir(path.join(miniRepo, 'src'), { recursive: true });
    await fsp.mkdir(path.join(miniRepo, 'docs', 'adr'), { recursive: true });
    await fsp.mkdir(path.join(miniRepo, 'skills', 'demo'), { recursive: true });

    await fsp.writeFile(path.join(miniRepo, 'src', 'index.ts'), 'export function helloWorld() { return "hi"; }\n');
    await fsp.writeFile(path.join(miniRepo, 'docs', 'adr', '0001-init.md'), '# 1. Init\n\n## Decision\nUse SQLite.\n');
    await fsp.writeFile(
      path.join(miniRepo, 'skills', 'demo', 'SKILL.md'),
      '---\nname: demo\ndescription: Demo skill.\n---\n\n# Demo\nRun checks.\n'
    );

    const indexer = new Tier1Indexer(store, makeMockEmbeddingProvider(), { repoRoot: miniRepo });
    const first = await indexer.indexAll();
    expect(first.scannedFiles).toBe(3);
    expect(first.indexedFiles).toBe(3);
    expect(first.skippedUnchanged).toBe(0);
    expect(first.tombstonedFiles).toBe(0);

    // Second pass with unchanged hashes skips all 3 files
    const second = await indexer.indexAll();
    expect(second.indexedFiles).toBe(0);
    expect(second.skippedUnchanged).toBe(3);

    // Delete file and re-index: tombstone deletes cleanly
    await fsp.unlink(path.join(miniRepo, 'src', 'index.ts'));
    const third = await indexer.indexAll();
    expect(third.tombstonedFiles).toBe(1);
    expect(store.getStats().documents).toBe(2);
  });

  it('validates 100-query golden eval rubric counts, splits, gates, and on-disk URIs', () => {
    const repoRoot = path.resolve(__dirname, '..');
    const raw = fs.readFileSync(path.join(repoRoot, 'evals', 'rag', 'cases.jsonl'), 'utf8').trim();
    const lines = raw.split('\n').map((l) => JSON.parse(l) as {
      id: string;
      split: 'dev' | 'test';
      query_class: string;
      query: string;
      expected_uris: string[];
      expected_gate: 'HIT' | 'FALLBACK_REQUIRED' | 'ABSTAIN';
    });

    expect(lines).toHaveLength(100);
    expect(lines.filter((c) => c.split === 'dev')).toHaveLength(70);
    expect(lines.filter((c) => c.split === 'test')).toHaveLength(30);

    const byClass = new Map<string, number>();
    for (const c of lines) {
      byClass.set(c.query_class, (byClass.get(c.query_class) ?? 0) + 1);
      if (c.query_class === 'freshness_miss') {
        expect(c.expected_gate).toBe('FALLBACK_REQUIRED');
        expect(c.expected_uris).toHaveLength(0);
      } else if (c.query_class === 'unanswerable_trap') {
        expect(c.expected_gate).toBe('ABSTAIN');
        expect(c.expected_uris).toHaveLength(0);
      } else {
        expect(c.expected_gate).toBe('HIT');
        expect(c.expected_uris.length).toBeGreaterThan(0);
        for (const uri of c.expected_uris) {
          expect(fs.existsSync(path.join(repoRoot, uri))).toBe(true);
        }
      }
    }

    expect(byClass.get('exact_lookup')).toBe(25);
    expect(byClass.get('conceptual_adr')).toBe(25);
    expect(byClass.get('multi_hop_graph')).toBe(20);
    expect(byClass.get('freshness_miss')).toBe(15);
    expect(byClass.get('unanswerable_trap')).toBe(15);
  });
});
