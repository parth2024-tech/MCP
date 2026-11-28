#!/usr/bin/env npx tsx
/**
 * Production Tier 1 RAG Index Lifecycle Manager ($ASE_HOME/rag.db).
 *
 * - Seeds $ASE_HOME/rag.db from .cache/rag-tier1.db via SQLite online backup when target
 *   is missing and model pin metadata matches.
 * - Incrementally syncs Tier 1 corpus (src/, docs/ excluding docs/vietnamese/, skills/ SKILL.md).
 * - Supports --dirty-only for sub-second git working-tree / HEAD delta updates.
 */

import { execSync } from 'child_process';
import fs from 'fs';
import path from 'path';
import BetterSqlite3 from 'better-sqlite3';
import { createPinnedEmbeddingProvider } from '../src/services/rag/pinned-embedder-adapter';
import { RagStore } from '../src/services/rag/rag-store';
import { Tier1Indexer } from '../src/services/rag/tier1-indexer';
import type { ModelPinInfo } from '../src/types/rag-providers';

const { getAseHome, getRepoRoot } = require('../src/utils/ase-home') as {
  getAseHome: () => string;
  getRepoRoot: (start?: string) => string;
};

function getArg(flag: string): string | undefined {
  const idx = process.argv.indexOf(flag);
  if (idx !== -1 && idx + 1 < process.argv.length) return process.argv[idx + 1];
  const eq = process.argv.find((a) => a.startsWith(`${flag}=`));
  return eq ? eq.slice(flag.length + 1) : undefined;
}

function hasFlag(flag: string): boolean {
  return process.argv.includes(flag);
}

function isCompatibleSeedDb(seedPath: string, expectedPin: ModelPinInfo): boolean {
  if (!fs.existsSync(seedPath)) return false;
  let db: InstanceType<typeof BetterSqlite3> | null = null;
  try {
    db = new BetterSqlite3(seedPath, { readonly: true });
    const row = db
      .prepare<[], { embed_model_id: string; embed_revision: string; onnx_sha256: string; dimensions: number; max_wordpieces: number }>(
        'SELECT embed_model_id, embed_revision, onnx_sha256, dimensions, max_wordpieces FROM rag_index_meta WHERE id = 1'
      )
      .get();
    if (!row) return false;
    return (
      row.embed_model_id === expectedPin.modelId &&
      row.embed_revision === expectedPin.revision &&
      row.onnx_sha256 === expectedPin.onnxSha256 &&
      row.dimensions === expectedPin.dimensions &&
      row.max_wordpieces === expectedPin.maxWordpieces
    );
  } catch {
    return false;
  } finally {
    if (db) db.close();
  }
}

async function seedDatabaseIfMissing(
  targetDb: string,
  seedDb: string,
  expectedPin: ModelPinInfo
): Promise<boolean> {
  if (fs.existsSync(targetDb)) return false;
  if (!isCompatibleSeedDb(seedDb, expectedPin)) return false;

  fs.mkdirSync(path.dirname(targetDb), { recursive: true });
  const tmpTarget = `${targetDb}.seed-tmp`;
  if (fs.existsSync(tmpTarget)) fs.unlinkSync(tmpTarget);

  const srcConn = new BetterSqlite3(seedDb, { readonly: true });
  try {
    await srcConn.backup(tmpTarget);
  } finally {
    srcConn.close();
  }
  fs.renameSync(tmpTarget, targetDb);
  return true;
}

function collectDirtyAndHeadFiles(repoRoot: string): string[] {
  const candidates = new Set<string>();
  const runGit = (cmd: string): void => {
    try {
      const out = execSync(cmd, { cwd: repoRoot, encoding: 'utf8' });
      for (const line of out.split('\n')) {
        const clean = line.trim();
        if (clean) candidates.add(clean);
      }
    } catch {
      // Ignore shallow-clone or missing HEAD~1 cleanly
    }
  };

  runGit('git diff --name-only HEAD~1..HEAD');
  runGit('git diff --name-only --cached');
  runGit('git diff --name-only');
  runGit('git ls-files --others --exclude-standard');

  return Array.from(candidates).filter(
    (p) => p.startsWith('src/') || p.startsWith('docs/') || p.startsWith('skills/')
  );
}

async function main(): Promise<void> {
  const repoRoot = getRepoRoot();
  const targetDb = path.resolve(
    repoRoot,
    getArg('--db') ?? process.env.ASE_RAG_DB_PATH?.trim() ?? path.join(getAseHome(), 'rag.db')
  );
  const seedDb = path.resolve(
    repoRoot,
    getArg('--seed') ?? path.join(repoRoot, '.cache', 'rag-tier1.db')
  );
  const dirtyOnly = hasFlag('--dirty-only');
  const noSeed = hasFlag('--no-seed');
  const quiet = hasFlag('--quiet');

  const embedder = await createPinnedEmbeddingProvider();
  const seeded = !noSeed ? await seedDatabaseIfMissing(targetDb, seedDb, embedder.pin) : false;

  const store = new RagStore(targetDb);
  try {
    const indexer = new Tier1Indexer(store, embedder, { repoRoot, roots: ['src', 'docs', 'skills'] });
    const hasExistingDocs = store.getStats().documents > 0;
    const summary =
      dirtyOnly && hasExistingDocs
        ? await indexer.syncFiles(collectDirtyAndHeadFiles(repoRoot))
        : await indexer.indexAll();

    if (!quiet) {
      process.stdout.write(
        `${JSON.stringify(
          {
            targetDb,
            seededFrom: seeded ? seedDb : null,
            mode: dirtyOnly && hasExistingDocs ? 'dirty-sync' : 'incremental-all',
            summary,
            stats: store.getStats(),
          },
          null,
          2
        )}\n`
      );
    }
  } finally {
    store.close();
  }
}

main().catch((err) => {
  process.stderr.write(`${err instanceof Error ? err.stack : String(err)}\n`);
  process.exit(1);
});
