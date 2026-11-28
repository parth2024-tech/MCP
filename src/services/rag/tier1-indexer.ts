import fsSync from 'fs';
import fs from 'fs/promises';
import path from 'path';
import type {
  DocumentUpsertInput,
  EmbeddingProvider,
  ParentSectionInput,
  SourceKind,
} from '../../types/rag-providers';
import {
  chunkCodeFile,
  chunkMarkdownFile,
  normalizeContent,
  sha256Hex,
  toPosixRelPath,
  type ChunkedDocument,
} from './chunker';
import { RagStore } from './rag-store';

const { getRepoRoot } = require('../../utils/ase-home') as { getRepoRoot: (start?: string) => string };

const DEFAULT_MAX_FILE_BYTES = 512 * 1024;
const SKIP_DIRS = new Set(['node_modules', 'dist', '.git', '.cache', '__pycache__', '.venv']);
const CODE_EXTS = new Set(['.ts', '.tsx', '.js', '.jsx', '.mjs', '.cjs', '.py', '.sh']);
const DOC_EXTS = new Set(['.md', '.mdx']);

export interface Tier1IndexSummary {
  readonly scannedFiles: number;
  readonly indexedFiles: number;
  readonly skippedUnchanged: number;
  readonly tombstonedFiles: number;
  readonly totalChunksWritten: number;
  readonly durationMs: number;
}

export interface Tier1IndexerOptions {
  readonly repoRoot?: string;
  readonly roots?: readonly string[];
  readonly version?: string;
  readonly maxFileBytes?: number;
}

function classifyTier1File(posixRelPath: string): { sourceKind: SourceKind; authorityRank: number } | null {
  const ext = path.posix.extname(posixRelPath).toLowerCase();
  if (posixRelPath.startsWith('docs/vietnamese/')) {
    return null;
  }
  if (posixRelPath.startsWith('docs/adr/') && DOC_EXTS.has(ext)) {
    return { sourceKind: 'adr', authorityRank: 90 };
  }
  if (posixRelPath.startsWith('skills/')) {
    if (
      path.posix.basename(posixRelPath) === 'SKILL.md' &&
      !posixRelPath.includes('/scripts/') &&
      !posixRelPath.includes('/examples/') &&
      !posixRelPath.includes('/benchmarks/')
    ) {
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

async function walkFiles(absDir: string, repoRoot: string, maxBytes: number, out: string[]): Promise<void> {
  let entries;
  try {
    entries = await fs.readdir(absDir, { withFileTypes: true });
  } catch {
    return;
  }

  entries.sort((a, b) => a.name.localeCompare(b.name));

  for (const entry of entries) {
    if (SKIP_DIRS.has(entry.name)) continue;
    const full = path.join(absDir, entry.name);
    const rel = toPosixRelPath(path.relative(repoRoot, full));
    if (rel === 'docs/vietnamese' || rel.startsWith('docs/vietnamese/')) continue;
    if (entry.isDirectory()) {
      if (
        rel.startsWith('skills/') &&
        (entry.name === 'scripts' || entry.name === 'examples' || entry.name === 'benchmarks')
      ) {
        continue;
      }
      await walkFiles(full, repoRoot, maxBytes, out);
      continue;
    }
    if (!entry.isFile()) continue;
    if (!classifyTier1File(rel)) continue;
    try {
      const st = await fs.stat(full);
      if (st.size <= maxBytes) {
        out.push(rel);
      }
    } catch {
      // File disappeared during walk; ignore cleanly.
    }
  }
}

function resolveDefaultRepoRoot(): string {
  const fromUtil = getRepoRoot();
  if (fsSyncExists(path.join(fromUtil, 'package.json')) || fsSyncExists(path.join(fromUtil, '.git'))) {
    return fromUtil;
  }
  let dir = path.resolve(__dirname);
  for (;;) {
    if (fsSyncExists(path.join(dir, 'package.json')) || fsSyncExists(path.join(dir, '.git'))) {
      return dir;
    }
    const parent = path.dirname(dir);
    if (parent === dir) return fromUtil;
    dir = parent;
  }
}

function fsSyncExists(p: string): boolean {
  try {
    fsSync.accessSync(p);
    return true;
  } catch {
    return false;
  }
}

export class Tier1Indexer {
  private readonly store: RagStore;
  private readonly embedder: EmbeddingProvider;
  private readonly repoRoot: string;
  private readonly roots: readonly string[];
  private readonly version: string;
  private readonly maxFileBytes: number;

  constructor(store: RagStore, embedder: EmbeddingProvider, options: Tier1IndexerOptions = {}) {
    this.store = store;
    this.embedder = embedder;
    this.repoRoot = options.repoRoot ? path.resolve(options.repoRoot) : resolveDefaultRepoRoot();
    this.roots = options.roots ?? ['skills', 'src', 'docs'];
    this.version = options.version ?? 'HEAD';
    this.maxFileBytes = options.maxFileBytes ?? DEFAULT_MAX_FILE_BYTES;
  }

  async discoverFiles(): Promise<string[]> {
    const files: string[] = [];
    for (const root of this.roots) {
      const abs = path.join(this.repoRoot, root);
      await walkFiles(abs, this.repoRoot, this.maxFileBytes, files);
    }
    files.sort((a, b) => a.localeCompare(b));
    return files;
  }

  async indexAll(): Promise<Tier1IndexSummary> {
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
      } else {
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

  async indexSingleFile(relPath: string): Promise<{ skipped: boolean; chunkCount: number }> {
    this.store.verifyOrInitModelMeta(this.embedder.pin);
    const posixRel = toPosixRelPath(relPath);
    const files = await this.discoverFiles();
    return this.indexFileInternal(posixRel, new Set(files));
  }

  /**
   * Fast incremental sync for a caller-supplied list of modified/added/deleted Tier 1 paths.
   * Tombstones deleted paths cleanly via fs read failure in indexFileInternal.
   */
  async syncFiles(relPaths: readonly string[]): Promise<Tier1IndexSummary> {
    const start = Date.now();
    this.store.verifyOrInitModelMeta(this.embedder.pin);
    const files = await this.discoverFiles();
    const knownFiles = new Set(files);

    const uniqueTargets = Array.from(new Set(relPaths.map((p) => toPosixRelPath(p))));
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
      } else {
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

  private async indexFileInternal(
    posixRel: string,
    knownFiles: ReadonlySet<string>
  ): Promise<{ skipped: boolean; chunkCount: number }> {
    const meta = classifyTier1File(posixRel);
    if (!meta) {
      return { skipped: true, chunkCount: 0 };
    }

    const absPath = path.join(this.repoRoot, posixRel);
    let raw: string;
    try {
      raw = await fs.readFile(absPath, 'utf8');
    } catch {
      this.store.deleteDocument(1, posixRel);
      return { skipped: true, chunkCount: 0 };
    }

    const normalized = normalizeContent(raw);
    const contentHash = sha256Hex(normalized);
    const existingHash = this.store.getDocumentHash(1, posixRel);
    if (existingHash === contentHash) {
      return { skipped: true, chunkCount: 0 };
    }

    const countTokens = (t: string): number => this.embedder.countWordPieces(t);
    const chunked: ChunkedDocument =
      meta.sourceKind === 'code'
        ? chunkCodeFile(posixRel, normalized, {
            tier: 1,
            version: this.version,
            knownRepoFiles: knownFiles,
            countTokens,
          })
        : chunkMarkdownFile(posixRel, normalized, {
            tier: 1,
            sourceKind: meta.sourceKind,
            version: this.version,
            knownRepoFiles: knownFiles,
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

    const upsert: DocumentUpsertInput = {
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
