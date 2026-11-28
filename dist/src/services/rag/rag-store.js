"use strict";
var __importDefault = (this && this.__importDefault) || function (mod) {
    return (mod && mod.__esModule) ? mod : { "default": mod };
};
Object.defineProperty(exports, "__esModule", { value: true });
exports.RagStore = exports.MAX_CHILD_WORDPIECES = exports.EMBED_BYTES = exports.EMBED_DIMS = void 0;
exports.l2Normalize = l2Normalize;
exports.buildFtsMatchQuery = buildFtsMatchQuery;
const fs_1 = __importDefault(require("fs"));
const path_1 = __importDefault(require("path"));
const symbols_1 = require("./symbols");
const web_sanitizer_1 = require("./web-sanitizer");
const { getAseHome } = require('../../utils/ase-home');
const { logger } = require('../../utils/logger');
// eslint-disable-next-line @typescript-eslint/no-require-imports
const BetterSqlite3 = require('better-sqlite3');
exports.EMBED_DIMS = 384;
exports.EMBED_BYTES = exports.EMBED_DIMS * 4;
exports.MAX_CHILD_WORDPIECES = 200;
const MIGRATIONS = [
    {
        version: 1,
        sql: `
      CREATE TABLE IF NOT EXISTS schema_migrations (
        version     INTEGER PRIMARY KEY,
        applied_at  INTEGER NOT NULL
      );

      CREATE TABLE IF NOT EXISTS rag_index_meta (
        id              INTEGER PRIMARY KEY CHECK (id = 1),
        embed_model_id  TEXT NOT NULL,
        embed_revision  TEXT NOT NULL,
        onnx_sha256     TEXT NOT NULL,
        dimensions      INTEGER NOT NULL CHECK (dimensions = 384),
        max_wordpieces  INTEGER NOT NULL CHECK (max_wordpieces > 0 AND max_wordpieces <= 256),
        updated_at      INTEGER NOT NULL
      );

      CREATE TABLE IF NOT EXISTS rag_documents (
        doc_id          INTEGER PRIMARY KEY AUTOINCREMENT,
        tier            INTEGER NOT NULL CHECK (tier IN (1, 2, 3)),
        authority_rank  INTEGER NOT NULL,
        canonical_uri   TEXT NOT NULL,
        source_kind     TEXT NOT NULL CHECK (source_kind IN ('code', 'skill', 'doc', 'adr', 'config', 'web')),
        title           TEXT NOT NULL,
        version         TEXT NOT NULL,
        content_hash    TEXT NOT NULL,
        simhash64       TEXT NULL,
        updated_at      INTEGER NOT NULL,
        expires_at      INTEGER NULL,

        UNIQUE (tier, canonical_uri),
        CHECK ((tier < 3 AND expires_at IS NULL) OR (tier = 3 AND expires_at IS NOT NULL)),
        CHECK (
          (tier = 1 AND authority_rank BETWEEN 70 AND 100) OR
          (tier = 2 AND authority_rank BETWEEN 40 AND 69)  OR
          (tier = 3 AND authority_rank BETWEEN 1  AND 30)
        )
      );

      CREATE INDEX IF NOT EXISTS idx_docs_tier_expires
        ON rag_documents (tier, expires_at)
        WHERE expires_at IS NOT NULL;
      CREATE INDEX IF NOT EXISTS idx_docs_hash ON rag_documents (content_hash);

      CREATE TABLE IF NOT EXISTS rag_parents (
        parent_id    INTEGER PRIMARY KEY AUTOINCREMENT,
        doc_id       INTEGER NOT NULL REFERENCES rag_documents(doc_id) ON DELETE CASCADE,
        section_key  TEXT NOT NULL,
        heading_path TEXT NOT NULL,
        start_line   INTEGER NOT NULL,
        end_line     INTEGER NOT NULL,
        token_count  INTEGER NOT NULL,
        content      TEXT NOT NULL,

        UNIQUE (doc_id, section_key)
      );

      CREATE INDEX IF NOT EXISTS idx_parents_doc ON rag_parents (doc_id);

      CREATE TABLE IF NOT EXISTS rag_chunks (
        chunk_id        INTEGER PRIMARY KEY AUTOINCREMENT,
        doc_id          INTEGER NOT NULL REFERENCES rag_documents(doc_id) ON DELETE CASCADE,
        parent_id       INTEGER NOT NULL REFERENCES rag_parents(parent_id) ON DELETE CASCADE,
        chunk_index     INTEGER NOT NULL,
        tier            INTEGER NOT NULL CHECK (tier IN (1, 2, 3)),
        authority_rank  INTEGER NOT NULL,
        version         TEXT NOT NULL,
        expires_at      INTEGER NULL,
        metadata_prefix TEXT NOT NULL,
        body_text       TEXT NOT NULL,
        indexed_text    TEXT NOT NULL,
        symbol_tokens   TEXT NOT NULL DEFAULT '',
        wordpiece_count INTEGER NOT NULL CHECK (wordpiece_count > 0 AND wordpiece_count <= 200),
        embedding       BLOB NOT NULL CHECK (length(embedding) = 1536),

        UNIQUE (parent_id, chunk_index),
        CHECK ((tier < 3 AND expires_at IS NULL) OR (tier = 3 AND expires_at IS NOT NULL)),
        CHECK (
          (tier = 1 AND authority_rank BETWEEN 70 AND 100) OR
          (tier = 2 AND authority_rank BETWEEN 40 AND 69)  OR
          (tier = 3 AND authority_rank BETWEEN 1  AND 30)
        )
      );

      CREATE INDEX IF NOT EXISTS idx_chunks_tier_exp ON rag_chunks (tier, expires_at);
      CREATE INDEX IF NOT EXISTS idx_chunks_doc ON rag_chunks (doc_id);

      CREATE VIRTUAL TABLE IF NOT EXISTS rag_chunks_fts USING fts5(
        indexed_text,
        symbol_tokens,
        content='rag_chunks',
        content_rowid='chunk_id',
        tokenize='unicode61'
      );

      CREATE TRIGGER IF NOT EXISTS rag_chunks_ai AFTER INSERT ON rag_chunks BEGIN
        INSERT INTO rag_chunks_fts(rowid, indexed_text, symbol_tokens)
        VALUES (new.chunk_id, new.indexed_text, new.symbol_tokens);
      END;

      CREATE TRIGGER IF NOT EXISTS rag_chunks_ad AFTER DELETE ON rag_chunks BEGIN
        INSERT INTO rag_chunks_fts(rag_chunks_fts, rowid, indexed_text, symbol_tokens)
        VALUES ('delete', old.chunk_id, old.indexed_text, old.symbol_tokens);
      END;

      CREATE TRIGGER IF NOT EXISTS rag_chunks_au AFTER UPDATE ON rag_chunks BEGIN
        INSERT INTO rag_chunks_fts(rag_chunks_fts, rowid, indexed_text, symbol_tokens)
        VALUES ('delete', old.chunk_id, old.indexed_text, old.symbol_tokens);
        INSERT INTO rag_chunks_fts(rowid, indexed_text, symbol_tokens)
        VALUES (new.chunk_id, new.indexed_text, new.symbol_tokens);
      END;

      CREATE TABLE IF NOT EXISTS rag_nodes (
        node_id    TEXT PRIMARY KEY,
        doc_id     INTEGER NOT NULL REFERENCES rag_documents(doc_id) ON DELETE CASCADE,
        node_type  TEXT NOT NULL CHECK (node_type IN ('file', 'symbol', 'section', 'skill', 'adr')),
        label      TEXT NOT NULL,
        parent_id  INTEGER NULL REFERENCES rag_parents(parent_id) ON DELETE SET NULL
      );

      CREATE INDEX IF NOT EXISTS idx_nodes_doc ON rag_nodes (doc_id);

      CREATE TABLE IF NOT EXISTS rag_edges (
        source_id  TEXT NOT NULL REFERENCES rag_nodes(node_id) ON DELETE CASCADE,
        target_id  TEXT NOT NULL,
        edge_type  TEXT NOT NULL CHECK (edge_type IN ('IMPORTS', 'DEFINES', 'CONTAINS', 'REFERENCES', 'SUPERSEDES', 'REQUIRES_SKILL')),
        doc_id     INTEGER NOT NULL REFERENCES rag_documents(doc_id) ON DELETE CASCADE,
        weight     REAL NOT NULL DEFAULT 1.0,
        PRIMARY KEY (source_id, target_id, edge_type)
      );

      CREATE INDEX IF NOT EXISTS idx_edges_target ON rag_edges (target_id, edge_type);
      CREATE INDEX IF NOT EXISTS idx_edges_doc ON rag_edges (doc_id);
    `,
    },
    {
        version: 2,
        sql: `
      CREATE TABLE IF NOT EXISTS rag_web_budget (
        utc_date     TEXT NOT NULL,
        provider_id  TEXT NOT NULL,
        calls_used   INTEGER NOT NULL DEFAULT 0 CHECK (calls_used >= 0),
        usd_spent    REAL NOT NULL DEFAULT 0.0 CHECK (usd_spent >= 0.0),
        updated_at   INTEGER NOT NULL,
        PRIMARY KEY (utc_date, provider_id)
      );
    `,
    },
    {
        version: 3,
        sql: `
      CREATE INDEX IF NOT EXISTS idx_nodes_label ON rag_nodes (label);
      CREATE INDEX IF NOT EXISTS idx_nodes_parent ON rag_nodes (parent_id) WHERE parent_id IS NOT NULL;
      CREATE INDEX IF NOT EXISTS idx_docs_canonical ON rag_documents (canonical_uri);
    `,
    },
];
function l2Normalize(vec) {
    if (vec.length !== exports.EMBED_DIMS) {
        throw new Error(`Expected ${exports.EMBED_DIMS}-dim vector, got ${vec.length}`);
    }
    let sumSq = 0;
    for (let i = 0; i < exports.EMBED_DIMS; i++) {
        const v = vec[i];
        if (!Number.isFinite(v)) {
            throw new Error(`Non-finite embedding value at index ${i}`);
        }
        sumSq += v * v;
    }
    const norm = Math.sqrt(sumSq);
    if (norm === 0) {
        throw new Error('Cannot normalize zero-norm embedding vector');
    }
    if (Math.abs(norm - 1.0) < 1e-4) {
        return vec;
    }
    const out = new Float32Array(exports.EMBED_DIMS);
    const inv = 1.0 / norm;
    for (let i = 0; i < exports.EMBED_DIMS; i++) {
        out[i] = vec[i] * inv;
    }
    return out;
}
function serializeEmbedding(vec) {
    const normalized = l2Normalize(vec);
    const buf = Buffer.allocUnsafe(exports.EMBED_BYTES);
    new Uint8Array(buf.buffer, buf.byteOffset, exports.EMBED_BYTES).set(new Uint8Array(normalized.buffer, normalized.byteOffset, exports.EMBED_BYTES));
    return buf;
}
function copyAlignedFloat32(blob, target, offsetFloats) {
    if (blob.byteLength !== exports.EMBED_BYTES) {
        throw new Error(`Corrupt embedding BLOB: expected ${exports.EMBED_BYTES} bytes, got ${blob.byteLength}`);
    }
    const destBytes = new Uint8Array(target.buffer, target.byteOffset + offsetFloats * 4, exports.EMBED_BYTES);
    destBytes.set(new Uint8Array(blob.buffer, blob.byteOffset, exports.EMBED_BYTES));
}
function buildFtsMatchQuery(rawQuery) {
    const tokens = (0, symbols_1.tokenizeProseForFts)(rawQuery);
    if (tokens.length === 0) {
        return '';
    }
    // Quote every literal token so '-', '/', ':', '.', and boolean keywords (AND/OR/NOT/NEAR)
    // never trigger FTS5 syntax errors or negation operators.
    return tokens.map((t) => `"${t.replace(/"/g, '')}"`).join(' OR ');
}
class RagStore {
    db;
    closed = false;
    cachedDataVersion = -1;
    cachedVectors = new Float32Array(0);
    cachedMeta = [];
    cachedTiers = new Uint8Array(0);
    cachedExpiresAt = new Float64Array(0);
    hasAnyTier3Cached = false;
    hydratedStmtCache = new Map();
    constructor(dbPath) {
        const resolvedPath = dbPath ?? path_1.default.join(getAseHome(), 'rag.db');
        if (resolvedPath !== ':memory:') {
            fs_1.default.mkdirSync(path_1.default.dirname(resolvedPath), { recursive: true });
        }
        this.db = new BetterSqlite3(resolvedPath);
        this.db.pragma('journal_mode = WAL');
        this.db.pragma('synchronous = NORMAL');
        this.db.pragma('foreign_keys = ON');
        this.db.pragma('temp_store = MEMORY');
        this.db.pragma('busy_timeout = 5000');
        this.runMigrations();
    }
    assertOpen() {
        if (this.closed) {
            throw new Error('RagStore handle is closed');
        }
    }
    runMigrations() {
        this.db.exec(`
      CREATE TABLE IF NOT EXISTS schema_migrations (
        version     INTEGER PRIMARY KEY,
        applied_at  INTEGER NOT NULL
      );
    `);
        const appliedRows = this.db
            .prepare('SELECT version FROM schema_migrations')
            .all();
        const applied = new Set(appliedRows.map((r) => r.version));
        for (const migration of MIGRATIONS) {
            if (applied.has(migration.version))
                continue;
            const apply = this.db.transaction(() => {
                this.db.exec(migration.sql);
                this.db
                    .prepare('INSERT INTO schema_migrations (version, applied_at) VALUES (?, ?)')
                    .run(migration.version, Date.now());
            });
            apply();
        }
    }
    /**
     * Verifies that the index's stored embedding pin matches the active model pin.
     * On mismatch, wipes indexed embeddings/chunks atomically so mixed vector spaces never coexist.
     */
    verifyOrInitModelMeta(pin) {
        this.assertOpen();
        if (pin.dimensions !== exports.EMBED_DIMS) {
            throw new Error(`Model pin dimensions ${pin.dimensions} !== expected ${exports.EMBED_DIMS}`);
        }
        const existing = this.db
            .prepare('SELECT embed_model_id, embed_revision, onnx_sha256, dimensions, max_wordpieces FROM rag_index_meta WHERE id = 1')
            .get();
        const matches = existing !== undefined &&
            existing.embed_model_id === pin.modelId &&
            existing.embed_revision === pin.revision &&
            existing.onnx_sha256 === pin.onnxSha256 &&
            existing.dimensions === pin.dimensions &&
            existing.max_wordpieces === pin.maxWordpieces;
        if (matches) {
            return { reset: false };
        }
        const tx = this.db.transaction(() => {
            if (existing !== undefined) {
                logger.warn('RagStore', 'Embedding pin changed; clearing rag_documents cascade for clean re-index', {
                    oldModel: existing.embed_model_id,
                    newModel: pin.modelId,
                    oldRev: existing.embed_revision,
                    newRev: pin.revision,
                });
                this.db.prepare('DELETE FROM rag_documents').run();
            }
            this.db
                .prepare(`INSERT OR REPLACE INTO rag_index_meta
           (id, embed_model_id, embed_revision, onnx_sha256, dimensions, max_wordpieces, updated_at)
           VALUES (1, ?, ?, ?, ?, ?, ?)`)
                .run(pin.modelId, pin.revision, pin.onnxSha256, pin.dimensions, pin.maxWordpieces, Date.now());
        });
        tx();
        this.invalidateVectorCache();
        return { reset: existing !== undefined };
    }
    getDocumentHash(tier, canonicalUri) {
        this.assertOpen();
        const row = this.db
            .prepare('SELECT content_hash FROM rag_documents WHERE tier = ? AND canonical_uri = ?')
            .get(tier, canonicalUri);
        return row ? row.content_hash : null;
    }
    /**
     * Atomically replaces a document, its parent sections, child chunks, FTS entries,
     * and graph nodes/edges. Skips completely if content_hash is unchanged.
     */
    upsertDocument(input) {
        this.assertOpen();
        const existing = this.db
            .prepare('SELECT doc_id, content_hash FROM rag_documents WHERE tier = ? AND canonical_uri = ?')
            .get(input.tier, input.canonicalUri);
        if (existing && existing.content_hash === input.contentHash) {
            return { docId: existing.doc_id, skipped: true, chunkCount: 0 };
        }
        let chunkCount = 0;
        const tx = this.db.transaction(() => {
            if (existing) {
                this.db.prepare('DELETE FROM rag_documents WHERE doc_id = ?').run(existing.doc_id);
            }
            const docRes = this.db
                .prepare(`INSERT INTO rag_documents
           (tier, authority_rank, canonical_uri, source_kind, title, version, content_hash, simhash64, updated_at, expires_at)
           VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`)
                .run(input.tier, input.authorityRank, input.canonicalUri, input.sourceKind, input.title, input.version, input.contentHash, input.simhash64 ?? null, input.updatedAt, input.expiresAt);
            const docId = Number(docRes.lastInsertRowid);
            const parentIdBySectionKey = new Map();
            const insertParent = this.db.prepare(`INSERT INTO rag_parents (doc_id, section_key, heading_path, start_line, end_line, token_count, content)
         VALUES (?, ?, ?, ?, ?, ?, ?)`);
            const insertChunk = this.db.prepare(`INSERT INTO rag_chunks
         (doc_id, parent_id, chunk_index, tier, authority_rank, version, expires_at,
          metadata_prefix, body_text, indexed_text, symbol_tokens, wordpiece_count, embedding)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`);
            for (const parent of input.parents) {
                const pRes = insertParent.run(docId, parent.sectionKey, parent.headingPath, parent.startLine, parent.endLine, parent.tokenCount, parent.content);
                const parentId = Number(pRes.lastInsertRowid);
                parentIdBySectionKey.set(parent.sectionKey, parentId);
                for (const child of parent.children) {
                    if (child.wordpieceCount <= 0 || child.wordpieceCount > exports.MAX_CHILD_WORDPIECES) {
                        throw new Error(`Child chunk ${input.canonicalUri}#${parent.sectionKey}[${child.chunkIndex}] violates wordpiece bound: ${child.wordpieceCount}`);
                    }
                    const embBuf = serializeEmbedding(child.embedding);
                    insertChunk.run(docId, parentId, child.chunkIndex, input.tier, input.authorityRank, input.version, input.expiresAt, child.metadataPrefix, child.bodyText, child.indexedText, child.symbolTokens, child.wordpieceCount, embBuf);
                    chunkCount++;
                }
            }
            const upsertNode = this.db.prepare(`INSERT OR REPLACE INTO rag_nodes (node_id, doc_id, node_type, label, parent_id)
         VALUES (?, ?, ?, ?, ?)`);
            for (const node of input.nodes) {
                const linkedParentId = node.parentSectionKey
                    ? parentIdBySectionKey.get(node.parentSectionKey) ?? null
                    : null;
                upsertNode.run(node.nodeId, docId, node.nodeType, node.label, linkedParentId);
            }
            const upsertEdge = this.db.prepare(`INSERT OR REPLACE INTO rag_edges (source_id, target_id, edge_type, doc_id, weight)
         VALUES (?, ?, ?, ?, ?)`);
            for (const edge of input.edges) {
                upsertEdge.run(edge.sourceId, edge.targetId, edge.edgeType, docId, edge.weight ?? 1.0);
            }
            return docId;
        });
        const docId = tx();
        this.invalidateVectorCache();
        return { docId, skipped: false, chunkCount };
    }
    deleteDocument(tier, canonicalUri) {
        this.assertOpen();
        const res = this.db
            .prepare('DELETE FROM rag_documents WHERE tier = ? AND canonical_uri = ?')
            .run(tier, canonicalUri);
        if (res.changes > 0) {
            this.invalidateVectorCache();
            return true;
        }
        return false;
    }
    /**
     * Removes any Tier 1 documents whose canonical_uri is absent from activeUris.
     */
    tombstoneMissingTier1(activeUris) {
        this.assertOpen();
        const existing = this.db
            .prepare('SELECT canonical_uri FROM rag_documents WHERE tier = 1')
            .all();
        let deleted = 0;
        const delStmt = this.db.prepare('DELETE FROM rag_documents WHERE tier = 1 AND canonical_uri = ?');
        const tx = this.db.transaction(() => {
            for (const row of existing) {
                if (!activeUris.has(row.canonical_uri)) {
                    deleted += delStmt.run(row.canonical_uri).changes;
                }
            }
        });
        tx();
        if (deleted > 0) {
            this.invalidateVectorCache();
        }
        return deleted;
    }
    purgeExpiredTier3(nowMs = Date.now()) {
        this.assertOpen();
        const res = this.db
            .prepare('DELETE FROM rag_documents WHERE tier = 3 AND expires_at <= ?')
            .run(nowMs);
        if (res.changes > 0) {
            this.invalidateVectorCache();
        }
        return res.changes;
    }
    invalidateVectorCache() {
        this.cachedDataVersion = -1;
        this.cachedVectors = new Float32Array(0);
        this.cachedMeta = [];
        this.cachedTiers = new Uint8Array(0);
        this.cachedExpiresAt = new Float64Array(0);
        this.hasAnyTier3Cached = false;
    }
    ensureVectorCache(nowMs) {
        const version = Number(this.db.pragma('data_version', { simple: true }));
        if (this.cachedDataVersion === version && this.cachedMeta.length > 0) {
            return;
        }
        const rows = this.db
            .prepare(`SELECT c.chunk_id, c.parent_id, c.doc_id, c.tier, c.authority_rank,
                d.canonical_uri, p.heading_path, c.version, c.indexed_text,
                c.expires_at, c.embedding
         FROM rag_chunks c
         JOIN rag_documents d ON d.doc_id = c.doc_id
         JOIN rag_parents p ON p.parent_id = c.parent_id
         WHERE c.expires_at IS NULL OR c.expires_at > ?
         ORDER BY c.chunk_id ASC`)
            .all(nowMs);
        const vectors = new Float32Array(rows.length * exports.EMBED_DIMS);
        const meta = new Array(rows.length);
        const tiers = new Uint8Array(rows.length);
        const expires = new Float64Array(rows.length);
        let hasTier3 = false;
        for (let i = 0; i < rows.length; i++) {
            const r = rows[i];
            copyAlignedFloat32(r.embedding, vectors, i * exports.EMBED_DIMS);
            tiers[i] = r.tier;
            expires[i] = r.expires_at ?? 0;
            if (r.tier === 3)
                hasTier3 = true;
            meta[i] = {
                chunkId: r.chunk_id,
                parentId: r.parent_id,
                docId: r.doc_id,
                tier: r.tier,
                authorityRank: r.authority_rank,
                canonicalUri: r.canonical_uri,
                headingPath: r.heading_path,
                version: r.version,
                indexedText: r.indexed_text,
                expiresAt: r.expires_at,
            };
        }
        this.cachedVectors = vectors;
        this.cachedMeta = meta;
        this.cachedTiers = tiers;
        this.cachedExpiresAt = expires;
        this.hasAnyTier3Cached = hasTier3;
        this.cachedDataVersion = version;
    }
    /**
     * Exact O(N * D) brute-force cosine similarity over normalized Float32Array vectors.
     * Checks PRAGMA data_version before serving to stay consistent across connections.
     */
    searchDense(queryVec, options = {}) {
        this.assertOpen();
        const nowMs = options.nowMs ?? Date.now();
        const limit = Math.max(1, options.limit ?? 50);
        const tierFilter = options.tiers && options.tiers.length > 0 ? new Set(options.tiers) : null;
        const qNorm = l2Normalize(queryVec);
        this.ensureVectorCache(nowMs);
        const count = this.cachedMeta.length;
        if (count === 0)
            return [];
        const cap = Math.min(limit, count);
        const topIdx = new Int32Array(cap);
        const topScores = new Float64Array(cap);
        let filled = 0;
        let minSlot = 0;
        let minScore = -Infinity;
        const vecs = this.cachedVectors;
        const tiers = this.cachedTiers;
        const expires = this.cachedExpiresAt;
        const fastPathNoFilter = !this.hasAnyTier3Cached && tierFilter === null;
        for (let i = 0; i < count; i++) {
            if (!fastPathNoFilter) {
                const exp = expires[i];
                if (exp !== 0 && exp <= nowMs)
                    continue;
                if (tierFilter !== null && !tierFilter.has(tiers[i]))
                    continue;
            }
            const base = i * exports.EMBED_DIMS;
            let s0 = 0;
            let s1 = 0;
            for (let d = 0; d < exports.EMBED_DIMS; d += 8) {
                s0 +=
                    qNorm[d] * vecs[base + d] +
                        qNorm[d + 1] * vecs[base + d + 1] +
                        qNorm[d + 2] * vecs[base + d + 2] +
                        qNorm[d + 3] * vecs[base + d + 3];
                s1 +=
                    qNorm[d + 4] * vecs[base + d + 4] +
                        qNorm[d + 5] * vecs[base + d + 5] +
                        qNorm[d + 6] * vecs[base + d + 6] +
                        qNorm[d + 7] * vecs[base + d + 7];
            }
            const dot = s0 + s1;
            if (filled < cap) {
                topIdx[filled] = i;
                topScores[filled] = dot;
                if (filled === 0 || dot < minScore) {
                    minScore = dot;
                    minSlot = filled;
                }
                filled++;
            }
            else if (dot > minScore) {
                topIdx[minSlot] = i;
                topScores[minSlot] = dot;
                // Re-scan tiny bounded top-K array to locate new minimum
                let nextMin = topScores[0];
                let nextSlot = 0;
                for (let k = 1; k < cap; k++) {
                    if (topScores[k] < nextMin) {
                        nextMin = topScores[k];
                        nextSlot = k;
                    }
                }
                minScore = nextMin;
                minSlot = nextSlot;
            }
        }
        const winners = new Array(filled);
        const meta = this.cachedMeta;
        for (let k = 0; k < filled; k++) {
            const m = meta[topIdx[k]];
            winners[k] = {
                chunkId: m.chunkId,
                parentId: m.parentId,
                docId: m.docId,
                tier: m.tier,
                authorityRank: m.authorityRank,
                canonicalUri: m.canonicalUri,
                headingPath: m.headingPath,
                version: m.version,
                indexedText: m.indexedText,
                score: topScores[k],
            };
        }
        winners.sort((a, b) => b.score - a.score ||
            b.authorityRank - a.authorityRank ||
            a.chunkId - b.chunkId);
        return winners;
    }
    searchBm25(queryText, options = {}) {
        this.assertOpen();
        const matchExpr = buildFtsMatchQuery(queryText);
        if (!matchExpr)
            return [];
        const nowMs = options.nowMs ?? Date.now();
        const limit = Math.max(1, options.limit ?? 50);
        const tierFilter = options.tiers && options.tiers.length > 0 ? new Set(options.tiers) : null;
        // Sort & slice inside FTS5 CTE first before 3-table B-tree join on winning rowids.
        const rows = this.db
            .prepare(`WITH hits AS (
           SELECT rowid AS chunk_id, bm25(rag_chunks_fts, 1.0, 2.0) AS raw_bm25
           FROM rag_chunks_fts
           WHERE rag_chunks_fts MATCH ?
           ORDER BY raw_bm25 ASC
           LIMIT ?
         )
         SELECT c.chunk_id, c.parent_id, c.doc_id, c.tier, c.authority_rank,
                d.canonical_uri, p.heading_path, c.version, c.indexed_text,
                h.raw_bm25
         FROM hits h
         JOIN rag_chunks c ON c.chunk_id = h.chunk_id
         JOIN rag_documents d ON d.doc_id = c.doc_id
         JOIN rag_parents p ON p.parent_id = c.parent_id
         WHERE (c.expires_at IS NULL OR c.expires_at > ?)
         ORDER BY h.raw_bm25 ASC, c.authority_rank DESC, c.chunk_id ASC
         LIMIT ?`)
            .all(matchExpr, Math.max(limit * 3, 120), nowMs, limit * 2);
        const out = [];
        for (const r of rows) {
            if (tierFilter && !tierFilter.has(r.tier))
                continue;
            out.push({
                chunkId: r.chunk_id,
                parentId: r.parent_id,
                docId: r.doc_id,
                tier: r.tier,
                authorityRank: r.authority_rank,
                canonicalUri: r.canonical_uri,
                headingPath: r.heading_path,
                version: r.version,
                indexedText: r.indexed_text,
                bm25Score: -r.raw_bm25,
            });
            if (out.length >= limit)
                break;
        }
        return out;
    }
    getGraphNeighbors(seedNodeIds, maxHops = 1) {
        this.assertOpen();
        if (seedNodeIds.length === 0 || maxHops <= 0)
            return [];
        const clampedHops = Math.min(2, Math.max(1, maxHops));
        const visited = new Set(seedNodeIds);
        let frontier = [...seedNodeIds];
        const results = [];
        const seenEdges = new Set();
        const outStmt = this.db.prepare(`SELECT e.source_id, e.target_id, e.edge_type, e.weight, e.doc_id, n.parent_id
       FROM rag_edges e
       LEFT JOIN rag_nodes n ON n.node_id = e.target_id
       WHERE e.source_id = ?`);
        const inStmt = this.db.prepare(`SELECT e.source_id, e.target_id, e.edge_type, e.weight, e.doc_id, n.parent_id
       FROM rag_edges e
       LEFT JOIN rag_nodes n ON n.node_id = e.source_id
       WHERE e.target_id = ?`);
        for (let depth = 1; depth <= clampedHops; depth++) {
            const nextFrontier = [];
            for (const nodeId of frontier) {
                const edges = [...outStmt.all(nodeId), ...inStmt.all(nodeId)];
                for (const e of edges) {
                    const edgeKey = `${e.source_id}|${e.target_id}|${e.edge_type}`;
                    if (!seenEdges.has(edgeKey)) {
                        seenEdges.add(edgeKey);
                        results.push({
                            sourceId: e.source_id,
                            targetId: e.target_id,
                            edgeType: e.edge_type,
                            depth,
                            weight: e.weight,
                            docId: e.doc_id,
                            parentId: e.parent_id,
                        });
                    }
                    const neighbor = e.source_id === nodeId ? e.target_id : e.source_id;
                    if (!visited.has(neighbor)) {
                        visited.add(neighbor);
                        nextFrontier.push(neighbor);
                    }
                }
            }
            frontier = nextFrontier;
            if (frontier.length === 0)
                break;
        }
        return results;
    }
    getParentsByIds(parentIds, nowMs = Date.now()) {
        this.assertOpen();
        if (parentIds.length === 0)
            return [];
        const placeholders = parentIds.map(() => '?').join(', ');
        const rows = this.db
            .prepare(`SELECT p.parent_id, p.doc_id, d.tier, d.authority_rank, d.canonical_uri,
                d.source_kind, d.version, p.section_key, p.heading_path,
                p.start_line, p.end_line, p.token_count, p.content,
                d.updated_at, d.expires_at
         FROM rag_parents p
         JOIN rag_documents d ON d.doc_id = p.doc_id
         WHERE p.parent_id IN (${placeholders})
           AND (d.expires_at IS NULL OR d.expires_at > ?)`)
            .all(...parentIds, nowMs);
        return rows.map((r) => ({
            parentId: r.parent_id,
            docId: r.doc_id,
            tier: r.tier,
            authorityRank: r.authority_rank,
            canonicalUri: r.canonical_uri,
            sourceKind: r.source_kind,
            version: r.version,
            sectionKey: r.section_key,
            headingPath: r.heading_path,
            startLine: r.start_line,
            endLine: r.end_line,
            tokenCount: r.token_count,
            content: r.content,
            updatedAt: r.updated_at,
            expiresAt: r.expires_at,
        }));
    }
    /**
     * Single-SQL-query batch hydration for ContextPacker: fetches parent sections,
     * document provenance (updated_at / expires_at / title), and any incoming SUPERSEDES edges
     * in one round-trip while enforcing query-time TTL.
     */
    getHydratedParentsForPacking(parentIds, nowMs = Date.now()) {
        this.assertOpen();
        if (parentIds.length === 0)
            return [];
        const placeholders = parentIds.map(() => '?').join(', ');
        let stmt = this.hydratedStmtCache.get(parentIds.length);
        if (!stmt) {
            stmt = this.db.prepare(`SELECT p.parent_id, p.doc_id, d.tier, d.authority_rank, d.canonical_uri,
                d.source_kind, d.title, d.version, d.updated_at, d.expires_at,
                p.section_key, p.heading_path, p.start_line, p.end_line,
                p.token_count, p.content,
                COALESCE((
                  SELECT group_concat(
                    src_d.doc_id || CHAR(31) || src_d.canonical_uri || CHAR(31) ||
                    REPLACE(src_d.title, CHAR(30), ' ') || CHAR(31) ||
                    src_d.tier || CHAR(31) || src_d.authority_rank,
                    CHAR(30)
                  )
                  FROM rag_edges e
                  JOIN rag_nodes tgt_n ON tgt_n.node_id = e.target_id
                  JOIN rag_nodes src_n ON src_n.node_id = e.source_id
                  JOIN rag_documents src_d ON src_d.doc_id = src_n.doc_id
                  WHERE e.edge_type = 'SUPERSEDES'
                    AND tgt_n.doc_id = d.doc_id
                    AND src_d.doc_id != d.doc_id
                    AND (src_d.expires_at IS NULL OR src_d.expires_at > ?)
                ), '') AS superseded_by_raw
         FROM rag_parents p
         JOIN rag_documents d ON d.doc_id = p.doc_id
         WHERE p.parent_id IN (${placeholders})
           AND (d.expires_at IS NULL OR d.expires_at > ?)`);
            this.hydratedStmtCache.set(parentIds.length, stmt);
        }
        const rows = stmt.all(nowMs, ...parentIds, nowMs);
        return rows.map((r) => {
            const superseding = new Map();
            if (r.superseded_by_raw) {
                for (const rec of r.superseded_by_raw.split('\x1e')) {
                    if (!rec)
                        continue;
                    const [docIdStr, byUri, byTitle, tierStr, rankStr] = rec.split('\x1f');
                    const byDocId = Number.parseInt(docIdStr ?? '', 10);
                    const byTier = Number.parseInt(tierStr ?? '1', 10);
                    const byAuthorityRank = Number.parseInt(rankStr ?? '75', 10);
                    if (!Number.isNaN(byDocId) && byUri && !superseding.has(byDocId)) {
                        superseding.set(byDocId, {
                            byDocId,
                            byUri,
                            byTitle: byTitle ?? byUri,
                            byTier: byTier === 1 || byTier === 2 || byTier === 3 ? byTier : 1,
                            byAuthorityRank: Number.isNaN(byAuthorityRank) ? 75 : byAuthorityRank,
                        });
                    }
                }
            }
            return {
                parentId: r.parent_id,
                docId: r.doc_id,
                tier: r.tier,
                authorityRank: r.authority_rank,
                canonicalUri: r.canonical_uri,
                sourceKind: r.source_kind,
                title: r.title,
                version: r.version,
                updatedAt: r.updated_at,
                expiresAt: r.expires_at,
                sectionKey: r.section_key,
                headingPath: r.heading_path,
                startLine: r.start_line,
                endLine: r.end_line,
                tokenCount: r.token_count,
                content: r.content,
                supersededBy: Array.from(superseding.values()),
            };
        });
    }
    /**
     * Resolves seed graph node IDs for a set of retrieved documents and parents.
     */
    getSeedNodesForResults(docIds, parentIds) {
        this.assertOpen();
        const out = new Set();
        if (docIds.length > 0) {
            const ph = docIds.map(() => '?').join(', ');
            const docRows = this.db
                .prepare(`SELECT canonical_uri FROM rag_documents WHERE doc_id IN (${ph})`)
                .all(...docIds);
            for (const r of docRows) {
                out.add(`file:${r.canonical_uri}`);
            }
        }
        if (parentIds.length > 0) {
            const ph = parentIds.map(() => '?').join(', ');
            const nodeRows = this.db
                .prepare(`SELECT node_id FROM rag_nodes WHERE parent_id IN (${ph})`)
                .all(...parentIds);
            for (const r of nodeRows) {
                out.add(r.node_id);
            }
        }
        return Array.from(out);
    }
    /**
     * Resolves graph neighbor node_ids (e.g. from 1-hop rag_edges traversal) into
     * representative chunks/parents so they can be injected into the candidate pool.
     */
    getRepresentativeChunksByNodeIds(nodeIds, options = {}) {
        this.assertOpen();
        if (nodeIds.length === 0)
            return [];
        const nowMs = options.nowMs ?? Date.now();
        const limit = Math.max(1, options.limit ?? 30);
        const tierFilter = options.tiers && options.tiers.length > 0 ? new Set(options.tiers) : null;
        const ph = nodeIds.map(() => '?').join(', ');
        const nodeRows = this.db
            .prepare(`SELECT node_id, doc_id, parent_id FROM rag_nodes WHERE node_id IN (${ph})`)
            .all(...nodeIds);
        const byParentStmt = this.db.prepare(`SELECT c.chunk_id, c.parent_id, c.doc_id, c.tier, c.authority_rank,
              d.canonical_uri, p.heading_path, c.version, c.indexed_text
       FROM rag_chunks c
       JOIN rag_documents d ON d.doc_id = c.doc_id
       JOIN rag_parents p ON p.parent_id = c.parent_id
       WHERE c.parent_id = ? AND (c.expires_at IS NULL OR c.expires_at > ?)
       ORDER BY c.chunk_index ASC
       LIMIT 1`);
        const byDocStmt = this.db.prepare(`SELECT c.chunk_id, c.parent_id, c.doc_id, c.tier, c.authority_rank,
              d.canonical_uri, p.heading_path, c.version, c.indexed_text
       FROM rag_chunks c
       JOIN rag_documents d ON d.doc_id = c.doc_id
       JOIN rag_parents p ON p.parent_id = c.parent_id
       WHERE c.doc_id = ? AND (c.expires_at IS NULL OR c.expires_at > ?)
       ORDER BY p.start_line ASC, c.chunk_index ASC
       LIMIT 1`);
        const seenParents = new Set();
        const out = [];
        for (const nr of nodeRows) {
            const row = nr.parent_id !== null
                ? byParentStmt.get(nr.parent_id, nowMs)
                : byDocStmt.get(nr.doc_id, nowMs);
            if (!row)
                continue;
            if (tierFilter && !tierFilter.has(row.tier))
                continue;
            if (seenParents.has(row.parent_id))
                continue;
            seenParents.add(row.parent_id);
            out.push({
                chunkId: row.chunk_id,
                parentId: row.parent_id,
                docId: row.doc_id,
                tier: row.tier,
                authorityRank: row.authority_rank,
                canonicalUri: row.canonical_uri,
                headingPath: row.heading_path,
                version: row.version,
                indexedText: row.indexed_text,
                score: 0,
            });
            if (out.length >= limit)
                break;
        }
        return out;
    }
    /**
     * Checks whether a file path or suffix exists in rag_documents.
     */
    hasIndexedPath(pathCandidate) {
        this.assertOpen();
        const clean = pathCandidate.replace(/^\.\//, '');
        const exact = this.db
            .prepare('SELECT 1 AS c FROM rag_documents WHERE canonical_uri = ? LIMIT 1')
            .get(clean);
        if (exact)
            return true;
        const escaped = clean.replace(/[%_]/g, '\\$&');
        const suffix = this.db
            .prepare("SELECT 1 AS c FROM rag_documents WHERE canonical_uri LIKE ? ESCAPE '\\' LIMIT 1")
            .get(`%/${escaped}`);
        return suffix !== undefined;
    }
    buildIdentifierFtsQuery(identifier) {
        const clean = identifier.replace(/"/g, '').trim();
        if (!clean)
            return null;
        const compact = (0, symbols_1.canonicalizeIdentifier)(clean);
        if (compact.length < 2)
            return null;
        const parts = clean
            .replace(/([a-z0-9])([A-Z])/g, '$1 $2')
            .replace(/([A-Z]+)([A-Z][a-z])/g, '$1 $2')
            .toLowerCase()
            .split(/[^a-z0-9]+/)
            .filter((t) => t.length >= 1);
        const phrase = parts.join(' ');
        if (phrase && phrase !== compact) {
            return `"${phrase}" OR "${compact}"`;
        }
        return `"${compact}"`;
    }
    /**
     * Checks whether an exact identifier or phrase exists in indexed nodes or FTS5 chunks.
     */
    hasIndexedIdentifier(identifier) {
        this.assertOpen();
        const symHit = this.db
            .prepare('SELECT 1 AS c FROM rag_nodes WHERE label = ? OR node_id = ? LIMIT 1')
            .get(identifier, `file:${identifier}`);
        if (symHit)
            return true;
        const ftsQuery = this.buildIdentifierFtsQuery(identifier);
        if (!ftsQuery)
            return false;
        const ftsHit = this.db
            .prepare('SELECT rowid FROM rag_chunks_fts WHERE rag_chunks_fts MATCH ? LIMIT 1')
            .get(ftsQuery);
        return ftsHit !== undefined;
    }
    /**
     * Checks whether an identifier/phrase exists inside repo code/docs/ADRs (excluding community skills/).
     */
    hasIndexedInCodeOrDocs(identifier) {
        this.assertOpen();
        const cleanedPhrase = identifier
            .toLowerCase()
            .split(/[^a-z0-9]+/)
            .filter((t) => t.length >= 2)
            .join(' ');
        if (!cleanedPhrase)
            return false;
        const hit = this.db
            .prepare(`SELECT f.rowid
         FROM rag_chunks_fts f
         JOIN rag_chunks c ON c.chunk_id = f.rowid
         JOIN rag_documents d ON d.doc_id = c.doc_id
         WHERE rag_chunks_fts MATCH ?
           AND d.source_kind IN ('code', 'adr', 'config')
         LIMIT 1`)
            .get(`"${cleanedPhrase.replace(/"/g, '')}"`);
        return hit !== undefined;
    }
    hasIndexedNodeLabel(label) {
        this.assertOpen();
        const row = this.db
            .prepare('SELECT 1 AS c FROM rag_nodes WHERE label = ? LIMIT 1')
            .get(label);
        return row !== undefined;
    }
    /**
     * Resolves repo-internal anchor documents (code/adr/doc) matching explicit file paths or symbol labels.
     */
    findRepoAnchorDocIds(filePaths, symbols) {
        this.assertOpen();
        const docIds = new Set();
        const exactUriStmt = this.db.prepare("SELECT doc_id FROM rag_documents WHERE canonical_uri = ? AND source_kind IN ('code', 'adr', 'doc', 'config') LIMIT 3");
        const suffixUriStmt = this.db.prepare("SELECT doc_id FROM rag_documents WHERE canonical_uri LIKE ? ESCAPE '\\' AND source_kind IN ('code', 'adr', 'doc', 'config') LIMIT 3");
        for (const fp of filePaths) {
            const clean = fp.replace(/^\.\//, '');
            const exact = exactUriStmt.all(clean);
            if (exact.length > 0) {
                for (const r of exact)
                    docIds.add(r.doc_id);
            }
            else {
                const esc = clean.replace(/[%_]/g, '\\$&');
                for (const r of suffixUriStmt.all(`%/${esc}`))
                    docIds.add(r.doc_id);
            }
        }
        const symStmt = this.db.prepare(`SELECT DISTINCT n.doc_id
       FROM rag_nodes n
       JOIN rag_documents d ON d.doc_id = n.doc_id
       WHERE n.label = ? AND d.source_kind IN ('code', 'adr', 'doc', 'config')
       LIMIT 3`);
        for (const sym of symbols) {
            for (const r of symStmt.all(sym))
                docIds.add(r.doc_id);
        }
        return Array.from(docIds);
    }
    expandAnchorNeighborhoodDocIds(anchorDocIds) {
        const expanded = new Set(anchorDocIds);
        const seedNodes = this.getSeedNodesForResults(anchorDocIds, []);
        if (seedNodes.length > 0) {
            const neighbors = this.getGraphNeighbors(seedNodes, 2);
            const neighborNodeIds = new Set();
            for (const e of neighbors) {
                neighborNodeIds.add(e.sourceId);
                neighborNodeIds.add(e.targetId);
            }
            const list = Array.from(neighborNodeIds);
            if (list.length > 0) {
                const ph = list.map(() => '?').join(', ');
                const rows = this.db
                    .prepare(`SELECT DISTINCT doc_id FROM rag_nodes WHERE node_id IN (${ph})`)
                    .all(...list);
                for (const r of rows)
                    expanded.add(r.doc_id);
            }
        }
        return Array.from(expanded);
    }
    /**
     * Batch-checks terms against the anchor docs' 2-hop neighborhood (expanding graph once).
     */
    findMissingTermsInAnchorNeighborhood(anchorDocIds, terms) {
        this.assertOpen();
        if (anchorDocIds.length === 0 || terms.length === 0)
            return [];
        const docList = this.expandAnchorNeighborhoodDocIds(anchorDocIds);
        const phDocs = docList.map(() => '?').join(', ');
        const stmt = this.db.prepare(`SELECT f.rowid
       FROM rag_chunks_fts f
       JOIN rag_chunks c ON c.chunk_id = f.rowid
       WHERE rag_chunks_fts MATCH ? AND c.doc_id IN (${phDocs})
       LIMIT 1`);
        const missing = [];
        for (const term of terms) {
            const ftsQuery = this.buildIdentifierFtsQuery(term);
            if (!ftsQuery || !stmt.get(ftsQuery, ...docList)) {
                if (!this.hasIndexedNodeLabel(term)) {
                    missing.push(term);
                }
            }
        }
        return missing;
    }
    /**
     * Checks whether a single term appears anywhere inside anchorDocIds or their 2-hop neighbor docs.
     */
    checkAnchorNeighborhoodContains(anchorDocIds, term) {
        this.assertOpen();
        if (anchorDocIds.length === 0)
            return false;
        const ftsQuery = this.buildIdentifierFtsQuery(term);
        if (!ftsQuery)
            return false;
        const docList = this.expandAnchorNeighborhoodDocIds(anchorDocIds);
        const phDocs = docList.map(() => '?').join(', ');
        const hit = this.db
            .prepare(`SELECT f.rowid
         FROM rag_chunks_fts f
         JOIN rag_chunks c ON c.chunk_id = f.rowid
         WHERE rag_chunks_fts MATCH ? AND c.doc_id IN (${phDocs})
         LIMIT 1`)
            .get(ftsQuery, ...docList);
        return hit !== undefined;
    }
    getWebBudgetUsage(providerId, utcDate = new Date().toISOString().slice(0, 10)) {
        this.assertOpen();
        const row = this.db
            .prepare('SELECT calls_used, usd_spent FROM rag_web_budget WHERE utc_date = ? AND provider_id = ?')
            .get(utcDate, providerId);
        return row ? { callsUsed: row.calls_used, usdSpent: row.usd_spent } : { callsUsed: 0, usdSpent: 0 };
    }
    tryConsumeWebBudget(providerId, policy, estimatedCostUsd, utcDate = new Date().toISOString().slice(0, 10)) {
        this.assertOpen();
        const tx = this.db.transaction(() => {
            const existing = this.db
                .prepare('SELECT calls_used, usd_spent FROM rag_web_budget WHERE utc_date = ? AND provider_id = ?')
                .get(utcDate, providerId);
            const curCalls = existing ? existing.calls_used : 0;
            const curUsd = existing ? existing.usd_spent : 0;
            if (curCalls + 1 > policy.maxCallsPerDay) {
                return {
                    allowed: false,
                    callsUsed: curCalls,
                    usdSpent: curUsd,
                    reason: `Daily call cap reached (${curCalls}/${policy.maxCallsPerDay}) for ${providerId}`,
                };
            }
            if (curUsd + estimatedCostUsd > policy.maxDailyUsd + 1e-9) {
                return {
                    allowed: false,
                    callsUsed: curCalls,
                    usdSpent: curUsd,
                    reason: `Daily USD cap reached ($${curUsd.toFixed(4)}/$${policy.maxDailyUsd.toFixed(4)}) for ${providerId}`,
                };
            }
            const nextCalls = curCalls + 1;
            const nextUsd = Number((curUsd + estimatedCostUsd).toFixed(6));
            this.db
                .prepare(`INSERT INTO rag_web_budget (utc_date, provider_id, calls_used, usd_spent, updated_at)
           VALUES (?, ?, ?, ?, ?)
           ON CONFLICT(utc_date, provider_id) DO UPDATE SET
             calls_used = excluded.calls_used,
             usd_spent = excluded.usd_spent,
             updated_at = excluded.updated_at`)
                .run(utcDate, providerId, nextCalls, nextUsd, Date.now());
            return { allowed: true, callsUsed: nextCalls, usdSpent: nextUsd };
        });
        return tx();
    }
    hasNearDuplicateTier3(simhash64, maxDistance = 3, nowMs = Date.now()) {
        this.assertOpen();
        const rows = this.db
            .prepare(`SELECT canonical_uri, simhash64
         FROM rag_documents
         WHERE tier = 3 AND simhash64 IS NOT NULL AND (expires_at IS NULL OR expires_at > ?)`)
            .all(nowMs);
        for (const r of rows) {
            if (!r.simhash64)
                continue;
            const dist = (0, web_sanitizer_1.hammingDistanceHex64)(simhash64, r.simhash64);
            if (dist <= maxDistance) {
                return { duplicate: true, matchedUri: r.canonical_uri, distance: dist };
            }
        }
        return { duplicate: false };
    }
    /**
     * Purges expired Tier 3 docs first, then enforces a hard LRU-by-expires_at cap.
     */
    enforceTier3Cap(maxDocs = 500, nowMs = Date.now()) {
        this.assertOpen();
        const expiredPurged = this.purgeExpiredTier3(nowMs);
        const activeCount = this.db
            .prepare('SELECT COUNT(*) AS c FROM rag_documents WHERE tier = 3')
            .get()?.c ?? 0;
        if (activeCount <= maxDocs) {
            return { expiredPurged, evictedForCap: 0 };
        }
        const overflow = activeCount - maxDocs;
        const tx = this.db.transaction(() => {
            const res = this.db
                .prepare(`DELETE FROM rag_documents
           WHERE doc_id IN (
             SELECT doc_id FROM rag_documents
             WHERE tier = 3
             ORDER BY expires_at ASC, updated_at ASC, doc_id ASC
             LIMIT ?
           )`)
                .run(overflow);
            return res.changes;
        });
        const evictedForCap = tx();
        if (evictedForCap > 0) {
            this.invalidateVectorCache();
        }
        return { expiredPurged, evictedForCap };
    }
    rebuildFts() {
        this.assertOpen();
        this.db.exec(`INSERT INTO rag_chunks_fts(rag_chunks_fts) VALUES('rebuild');`);
    }
    getStats() {
        this.assertOpen();
        const countOf = (table) => this.db.prepare(`SELECT COUNT(*) AS c FROM ${table}`).get()?.c ?? 0;
        const tierRows = this.db
            .prepare('SELECT tier, COUNT(*) AS c FROM rag_documents GROUP BY tier')
            .all();
        const tierCounts = { 1: 0, 2: 0, 3: 0 };
        for (const r of tierRows) {
            tierCounts[r.tier] = r.c;
        }
        return {
            documents: countOf('rag_documents'),
            parents: countOf('rag_parents'),
            chunks: countOf('rag_chunks'),
            nodes: countOf('rag_nodes'),
            edges: countOf('rag_edges'),
            tierCounts,
        };
    }
    /** Expose raw SQL handle strictly for deterministic schema/invariant verification in tests. */
    get rawDb() {
        this.assertOpen();
        return this.db;
    }
    close() {
        if (!this.closed) {
            this.invalidateVectorCache();
            this.db.close();
            this.closed = true;
        }
    }
}
exports.RagStore = RagStore;
