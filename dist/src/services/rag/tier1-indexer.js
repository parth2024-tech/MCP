"use strict";
var __importDefault = (this && this.__importDefault) || function (mod) {
    return (mod && mod.__esModule) ? mod : { "default": mod };
};
Object.defineProperty(exports, "__esModule", { value: true });
exports.Tier1Indexer = void 0;
const fs_1 = __importDefault(require("fs"));
const promises_1 = __importDefault(require("fs/promises"));
const path_1 = __importDefault(require("path"));
const chunker_1 = require("./chunker");
const { getRepoRoot } = require('../../utils/ase-home');
const DEFAULT_MAX_FILE_BYTES = 512 * 1024;
const SKIP_DIRS = new Set(['node_modules', 'dist', '.git', '.cache', '__pycache__', '.venv']);
const CODE_EXTS = new Set(['.ts', '.tsx', '.js', '.jsx', '.mjs', '.cjs', '.py', '.sh']);
const DOC_EXTS = new Set(['.md', '.mdx']);
function classifyTier1File(posixRelPath) {
    const ext = path_1.default.posix.extname(posixRelPath).toLowerCase();
    if (posixRelPath.startsWith('docs/vietnamese/')) {
        return null;
    }
    if (posixRelPath.startsWith('docs/adr/') && DOC_EXTS.has(ext)) {
        return { sourceKind: 'adr', authorityRank: 90 };
    }
    if (posixRelPath.startsWith('skills/')) {
        if (path_1.default.posix.basename(posixRelPath) === 'SKILL.md' &&
            !posixRelPath.includes('/scripts/') &&
            !posixRelPath.includes('/examples/') &&
            !posixRelPath.includes('/benchmarks/')) {
            return { sourceKind: 'skill', authorityRank: 85 };
        }
        return null;
    }
    if (posixRelPath.startsWith('docs/') && DOC_EXTS.has(ext)) {
        return { sourceKind: 'doc', authorityRank: 75 };
    }
    if (posixRelPath.startsWith('src/') && CODE_EXTS.has(ext)) {
        return { sourceKind: 'code', authorityRank: 100 };
    }
    if (CODE_EXTS.has(ext)) {
        return { sourceKind: 'code', authorityRank: 95 };
    }
    if (DOC_EXTS.has(ext)) {
        return { sourceKind: 'doc', authorityRank: 75 };
    }
    return null;
}
async function walkFiles(absDir, repoRoot, maxBytes, out) {
    let entries;
    try {
        entries = await promises_1.default.readdir(absDir, { withFileTypes: true });
    }
    catch {
        return;
    }
    entries.sort((a, b) => a.name.localeCompare(b.name));
    for (const entry of entries) {
        if (SKIP_DIRS.has(entry.name))
            continue;
        const full = path_1.default.join(absDir, entry.name);
        const rel = (0, chunker_1.toPosixRelPath)(path_1.default.relative(repoRoot, full));
        if (rel === 'docs/vietnamese' || rel.startsWith('docs/vietnamese/'))
            continue;
        if (entry.isDirectory()) {
            if (rel.startsWith('skills/') &&
                (entry.name === 'scripts' || entry.name === 'examples' || entry.name === 'benchmarks')) {
                continue;
            }
            await walkFiles(full, repoRoot, maxBytes, out);
            continue;
        }
        if (!entry.isFile())
            continue;
        if (!classifyTier1File(rel))
            continue;
        try {
            const st = await promises_1.default.stat(full);
            if (st.size <= maxBytes) {
                out.push(rel);
            }
        }
        catch {
            // File disappeared during walk; ignore cleanly.
        }
    }
}
function resolveDefaultRepoRoot() {
    const fromUtil = getRepoRoot();
    if (fsSyncExists(path_1.default.join(fromUtil, 'package.json')) || fsSyncExists(path_1.default.join(fromUtil, '.git'))) {
        return fromUtil;
    }
    let dir = path_1.default.resolve(__dirname);
    for (;;) {
        if (fsSyncExists(path_1.default.join(dir, 'package.json')) || fsSyncExists(path_1.default.join(dir, '.git'))) {
            return dir;
        }
        const parent = path_1.default.dirname(dir);
        if (parent === dir)
            return fromUtil;
        dir = parent;
    }
}
function fsSyncExists(p) {
    try {
        fs_1.default.accessSync(p);
        return true;
    }
    catch {
        return false;
    }
}
class Tier1Indexer {
    store;
    embedder;
    repoRoot;
    roots;
    version;
    maxFileBytes;
    constructor(store, embedder, options = {}) {
        this.store = store;
        this.embedder = embedder;
        this.repoRoot = options.repoRoot ? path_1.default.resolve(options.repoRoot) : resolveDefaultRepoRoot();
        this.roots = options.roots ?? ['skills', 'src', 'docs'];
        this.version = options.version ?? 'HEAD';
        this.maxFileBytes = options.maxFileBytes ?? DEFAULT_MAX_FILE_BYTES;
    }
    async discoverFiles() {
        const files = [];
        for (const root of this.roots) {
            const abs = path_1.default.join(this.repoRoot, root);
            await walkFiles(abs, this.repoRoot, this.maxFileBytes, files);
        }
        files.sort((a, b) => a.localeCompare(b));
        return files;
    }
    async indexAll() {
        const start = Date.now();
        this.store.verifyOrInitModelMeta(this.embedder.pin);
        const files = await this.discoverFiles();
        const knownFiles = new Set(files);
        let indexedFiles = 0;
        let skippedUnchanged = 0;
        let totalChunksWritten = 0;
        for (const relPath of files) {
            const res = await this.indexFileInternal(relPath, knownFiles);
            if (res.skipped) {
                skippedUnchanged++;
            }
            else {
                indexedFiles++;
                totalChunksWritten += res.chunkCount;
            }
        }
        const tombstonedFiles = this.store.tombstoneMissingTier1(knownFiles);
        return {
            scannedFiles: files.length,
            indexedFiles,
            skippedUnchanged,
            tombstonedFiles,
            totalChunksWritten,
            durationMs: Date.now() - start,
        };
    }
    async indexSingleFile(relPath) {
        this.store.verifyOrInitModelMeta(this.embedder.pin);
        const posixRel = (0, chunker_1.toPosixRelPath)(relPath);
        const files = await this.discoverFiles();
        return this.indexFileInternal(posixRel, new Set(files));
    }
    /**
     * Fast incremental sync for a caller-supplied list of modified/added/deleted Tier 1 paths.
     * Tombstones deleted paths cleanly via fs read failure in indexFileInternal.
     */
    async syncFiles(relPaths) {
        const start = Date.now();
        this.store.verifyOrInitModelMeta(this.embedder.pin);
        const files = await this.discoverFiles();
        const knownFiles = new Set(files);
        const uniqueTargets = Array.from(new Set(relPaths.map((p) => (0, chunker_1.toPosixRelPath)(p))));
        let indexedFiles = 0;
        let skippedUnchanged = 0;
        let totalChunksWritten = 0;
        let tombstonedFiles = 0;
        for (const posixRel of uniqueTargets) {
            if (!knownFiles.has(posixRel)) {
                if (this.store.deleteDocument(1, posixRel)) {
                    tombstonedFiles++;
                }
                continue;
            }
            const res = await this.indexFileInternal(posixRel, knownFiles);
            if (res.skipped) {
                skippedUnchanged++;
            }
            else {
                indexedFiles++;
                totalChunksWritten += res.chunkCount;
            }
        }
        return {
            scannedFiles: uniqueTargets.length,
            indexedFiles,
            skippedUnchanged,
            tombstonedFiles,
            totalChunksWritten,
            durationMs: Date.now() - start,
        };
    }
    async indexFileInternal(posixRel, knownFiles) {
        const meta = classifyTier1File(posixRel);
        if (!meta) {
            return { skipped: true, chunkCount: 0 };
        }
        const absPath = path_1.default.join(this.repoRoot, posixRel);
        let raw;
        try {
            raw = await promises_1.default.readFile(absPath, 'utf8');
        }
        catch {
            this.store.deleteDocument(1, posixRel);
            return { skipped: true, chunkCount: 0 };
        }
        const normalized = (0, chunker_1.normalizeContent)(raw);
        const contentHash = (0, chunker_1.sha256Hex)(normalized);
        const existingHash = this.store.getDocumentHash(1, posixRel);
        if (existingHash === contentHash) {
            return { skipped: true, chunkCount: 0 };
        }
        const countTokens = (t) => this.embedder.countWordPieces(t);
        const chunked = meta.sourceKind === 'code'
            ? (0, chunker_1.chunkCodeFile)(posixRel, normalized, {
                tier: 1,
                version: this.version,
                knownRepoFiles: knownFiles,
                countTokens,
            })
            : (0, chunker_1.chunkMarkdownFile)(posixRel, normalized, {
                tier: 1,
                sourceKind: meta.sourceKind,
                version: this.version,
                knownRepoFiles: knownFiles,
                countTokens,
            });
        const embeddedParents = [];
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
        const upsert = {
            tier: 1,
            authorityRank: meta.authorityRank,
            canonicalUri: posixRel,
            sourceKind: meta.sourceKind,
            title: chunked.title,
            version: this.version,
            contentHash: chunked.contentHash,
            simhash64: null,
            updatedAt: Date.now(),
            expiresAt: null,
            parents: embeddedParents,
            nodes: chunked.nodes,
            edges: chunked.edges,
        };
        const res = this.store.upsertDocument(upsert);
        return { skipped: res.skipped, chunkCount: res.chunkCount };
    }
}
exports.Tier1Indexer = Tier1Indexer;
