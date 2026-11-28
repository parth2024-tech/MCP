#!/usr/bin/env npx tsx
/**
 * Phase 2 Hybrid RAG Evaluation Runner.
 *
 * Strictly enforces dev/test split discipline: default --split=dev so tuning never leaks into test.
 * Evaluates Classes 1-3 (Recall@10, Hit@10, MRR), Class 4 (FALLBACK_REQUIRED rate),
 * Class 5 (ABSTAIN rate), and query latency p50/p95 against Phase 2 exit gates.
 *
 * Usage:
 *   npx tsx evals/rag/run-eval.ts [--split dev|test|all] [--db .cache/rag-tier1.db]
 *     [--rebuild] [--verbose] [--max-parents-per-doc 2]
 */

import { execSync } from 'child_process';
import crypto from 'crypto';
import fs from 'fs';
import path from 'path';
import { RagStore } from '../../src/services/rag/rag-store';
import { createPinnedEmbeddingProvider } from '../../src/services/rag/pinned-embedder-adapter';
import { Tier1Indexer } from '../../src/services/rag/tier1-indexer';
import { HybridRetriever, NoopReranker, type HybridRetrieverConfig } from '../../src/services/rag/hybrid-retriever';
import { ContextPacker } from '../../src/services/rag/context-packer';
import type { ConfidenceGateDecision } from '../../src/types/rag-providers';

// eslint-disable-next-line @typescript-eslint/no-require-imports
const { EvalStore } = require('../eval-store') as {
  EvalStore: new () => {
    insertRows(rows: Record<string, unknown>[]): void;
    close(): void;
  };
};

interface GoldenRagCase {
  readonly id: string;
  readonly split: 'dev' | 'test';
  readonly query_class: 'exact_lookup' | 'conceptual_adr' | 'multi_hop_graph' | 'freshness_miss' | 'unanswerable_trap';
  readonly query: string;
  readonly expected_uris: readonly string[];
  readonly expected_gate: ConfidenceGateDecision;
}

interface CaseEvalOutcome {
  readonly id: string;
  readonly split: 'dev' | 'test';
  readonly queryClass: GoldenRagCase['query_class'];
  readonly query: string;
  readonly expectedUris: readonly string[];
  readonly expectedGate: ConfidenceGateDecision;
  readonly gotGate: ConfidenceGateDecision;
  readonly gateReason: string;
  readonly topConfidence: number;
  readonly entityCoverage: number;
  readonly topUris: readonly string[];
  readonly recallAt10: number;
  readonly hitAt10: boolean;
  readonly rr: number;
  readonly gatePass: boolean;
  readonly pass: boolean;
  readonly latencyMs: number;
  readonly packLatencyMs: number;
  readonly budgetRespected: boolean;
  readonly abstainClean: boolean;
}

function getArg(flag: string, fallback?: string): string | undefined {
  const idx = process.argv.indexOf(flag);
  if (idx !== -1 && idx + 1 < process.argv.length) {
    return process.argv[idx + 1];
  }
  const eq = process.argv.find((a) => a.startsWith(`${flag}=`));
  if (eq) return eq.slice(flag.length + 1);
  return fallback;
}

function hasFlag(flag: string): boolean {
  return process.argv.includes(flag);
}

function percentile(values: readonly number[], p: number): number {
  if (values.length === 0) return 0;
  const sorted = [...values].sort((a, b) => a - b);
  const idx = Math.min(sorted.length - 1, Math.floor((p / 100) * sorted.length));
  return Number(sorted[idx].toFixed(2));
}

function getGitSha(repoRoot: string): string {
  try {
    return execSync('git rev-parse HEAD', { cwd: repoRoot, encoding: 'utf8' }).trim();
  } catch {
    return 'unknown';
  }
}

function summarize(outcomes: readonly CaseEvalOutcome[]) {
  const pos = outcomes.filter((o) => o.expectedGate === 'HIT');
  const class4 = outcomes.filter((o) => o.queryClass === 'freshness_miss');
  const class5 = outcomes.filter((o) => o.queryClass === 'unanswerable_trap');

  const avg = (arr: readonly number[]): number =>
    arr.length === 0 ? 0 : Number((arr.reduce((a, b) => a + b, 0) / arr.length).toFixed(4));

  const recallAt10 = avg(pos.map((o) => o.recallAt10));
  const hitAt10 = avg(pos.map((o) => (o.hitAt10 ? 1 : 0)));
  const mrr = avg(pos.map((o) => o.rr));
  const positiveGateHitRate = avg(pos.map((o) => (o.gatePass ? 1 : 0)));

  const classBreakdown: Record<string, { total: number; recallAt10: number; hitAt10: number; mrr: number; gatePassRate: number }> = {};
  for (const cls of ['exact_lookup', 'conceptual_adr', 'multi_hop_graph', 'freshness_miss', 'unanswerable_trap'] as const) {
    const sub = outcomes.filter((o) => o.queryClass === cls);
    if (sub.length === 0) continue;
    classBreakdown[cls] = {
      total: sub.length,
      recallAt10: avg(sub.map((o) => o.recallAt10)),
      hitAt10: avg(sub.map((o) => (o.hitAt10 ? 1 : 0))),
      mrr: avg(sub.map((o) => o.rr)),
      gatePassRate: avg(sub.map((o) => (o.gatePass ? 1 : 0))),
    };
  }

  const class4FallbackRate = avg(class4.map((o) => (o.gatePass ? 1 : 0)));
  const class5AbstainRate = avg(class5.map((o) => (o.gatePass ? 1 : 0)));
  const latencies = outcomes.map((o) => o.latencyMs);
  const packLatencies = outcomes.map((o) => o.packLatencyMs);
  const e2eLatencies = outcomes.map((o) => o.latencyMs + o.packLatencyMs);
  const allBudgetsRespected = outcomes.every((o) => o.budgetRespected);
  const allAbstainsClean = outcomes.every((o) => o.abstainClean);

  const gates = {
    recallAt10_gte_0_90: recallAt10 >= 0.9,
    mrr_gte_0_75: mrr >= 0.75,
    class4_gte_0_90: class4.length === 0 ? true : class4FallbackRate >= 0.9,
    class5_gte_0_95: class5.length === 0 ? true : class5AbstainRate >= 0.95,
    p95_lte_60ms: percentile(latencies, 95) <= 60,
    packP95_lte_5ms: percentile(packLatencies, 95) <= 5,
    e2eP95_lte_60ms: percentile(e2eLatencies, 95) <= 60,
    budgetsAndAbstainClean: allBudgetsRespected && allAbstainsClean,
  };

  return {
    total: outcomes.length,
    positiveCount: pos.length,
    recallAt10,
    hitAt10,
    mrr,
    positiveGateHitRate,
    class4FallbackRate,
    class5AbstainRate,
    latencyP50Ms: percentile(latencies, 50),
    latencyP95Ms: percentile(latencies, 95),
    packLatencyP50Ms: percentile(packLatencies, 50),
    packLatencyP95Ms: percentile(packLatencies, 95),
    e2eLatencyP95Ms: percentile(e2eLatencies, 95),
    classBreakdown,
    gates,
    allGatesPassed: Object.values(gates).every(Boolean),
  };
}

async function main(): Promise<void> {
  const repoRoot = path.resolve(__dirname, '../..');
  const splitArgRaw = getArg('--split', 'dev') ?? 'dev';
  if (splitArgRaw !== 'dev' && splitArgRaw !== 'test' && splitArgRaw !== 'all') {
    throw new Error(`Invalid --split value "${splitArgRaw}"; expected dev | test | all`);
  }
  const splitArg = splitArgRaw;
  const dbPath = path.resolve(repoRoot, getArg('--db', '.cache/rag-tier1.db') ?? '.cache/rag-tier1.db');
  const rebuild = hasFlag('--rebuild');
  const verbose = hasFlag('--verbose');
  const noStore = hasFlag('--no-record');

  const config: HybridRetrieverConfig = {
    denseWeight: Number(getArg('--dense-weight', '1.15')),
    bm25Weight: Number(getArg('--bm25-weight', '1.25')),
    graphWeight: Number(getArg('--graph-weight', '0.45')),
    maxParentsPerDoc: Number(getArg('--max-parents-per-doc', '2')),
    minLocalCosine: Number(getArg('--min-local-cosine', '0.30')),
    externalFreshCosineFloor: Number(getArg('--external-cosine-floor', '0.72')),
    topKParents: 10,
  };

  const casesPath = path.join(repoRoot, 'evals', 'rag', 'cases.jsonl');
  const allCases: GoldenRagCase[] = fs
    .readFileSync(casesPath, 'utf8')
    .trim()
    .split('\n')
    .map((l) => JSON.parse(l) as GoldenRagCase);

  const selectedCases =
    splitArg === 'all' ? allCases : allCases.filter((c) => c.split === splitArg);

  const store = new RagStore(dbPath);
  const embedder = await createPinnedEmbeddingProvider();

  if (rebuild || store.getStats().documents === 0) {
    const indexer = new Tier1Indexer(store, embedder, { repoRoot, roots: ['src', 'docs', 'skills'] });
    await indexer.indexAll();
  } else {
    store.verifyOrInitModelMeta(embedder.pin);
  }

  const reranker = new NoopReranker();
  const retriever = new HybridRetriever(store, embedder, reranker, config);
  const packer = new ContextPacker();
  // Warm full retrieval + packing pipeline once outside per-query latency measurement
  const warmRes = await retriever.retrieve('warmup query', { topK: 10 });
  packer.packFromStore(store, 'warmup query', warmRes.gate, warmRes.results, { maxTotalTokens: 2400 });
  const outcomes: CaseEvalOutcome[] = [];

  for (const tc of selectedCases) {
    const res = await retriever.retrieve(tc.query, { topK: 10 });
    const bundle = packer.packFromStore(store, tc.query, res.gate, res.results, { maxTotalTokens: 2400 });
    const topUris: string[] = [];
    const seenUri = new Set<string>();
    for (const item of res.results) {
      if (!seenUri.has(item.parent.canonicalUri)) {
        seenUri.add(item.parent.canonicalUri);
        topUris.push(item.parent.canonicalUri);
      }
    }

    let recallAt10 = 0;
    let hitAt10 = false;
    let rr = 0;

    if (tc.expected_uris.length > 0) {
      const matched = tc.expected_uris.filter((u) => seenUri.has(u));
      recallAt10 = matched.length / tc.expected_uris.length;
      hitAt10 = matched.length > 0;

      // Reciprocal rank measured over parent list rank (1-indexed)
      for (let i = 0; i < res.results.length; i++) {
        if (tc.expected_uris.includes(res.results[i].parent.canonicalUri)) {
          rr = 1 / (i + 1);
          break;
        }
      }
    } else {
      recallAt10 = 1;
      hitAt10 = true;
      rr = 1;
    }

    const gatePass = res.gate.decision === tc.expected_gate;
    const pass =
      tc.expected_gate === 'HIT'
        ? gatePass && hitAt10
        : gatePass;

    outcomes.push({
      id: tc.id,
      split: tc.split,
      queryClass: tc.query_class,
      query: tc.query,
      expectedUris: tc.expected_uris,
      expectedGate: tc.expected_gate,
      gotGate: res.gate.decision,
      gateReason: res.gate.reason,
      topConfidence: Number(res.gate.topConfidence.toFixed(4)),
      entityCoverage: Number(res.gate.entityCoverage.toFixed(4)),
      topUris: topUris.slice(0, 5),
      recallAt10: Number(recallAt10.toFixed(4)),
      hitAt10,
      rr: Number(rr.toFixed(4)),
      gatePass,
      pass,
      latencyMs: res.latencyMs,
      packLatencyMs: bundle.packLatencyMs,
      budgetRespected: bundle.totalTokens <= bundle.maxTotalTokens,
      abstainClean: res.gate.decision === 'ABSTAIN' ? bundle.evidence.length === 0 : true,
    });
  }

  const runId = `rag-p2-${Date.now()}-${crypto.randomBytes(4).toString('hex')}`;
  const gitSha = getGitSha(repoRoot);

  if (!noStore) {
    const evalStore = new EvalStore();
    try {
      evalStore.insertRows(
        outcomes.map((o) => ({
          run_id: runId,
          suite: 'rag-phase2',
          split: o.split,
          case_id: o.id,
          git_sha: gitSha,
          embed_model: embedder.pin.modelId,
          embed_rev: embedder.pin.revision,
          llm_model_id: reranker.id,
          prompt_hash: crypto.createHash('sha256').update(JSON.stringify(config)).digest('hex').slice(0, 12),
          mode: 'hybrid-rrf-exact',
          expected: `${o.expectedGate}:${o.expectedUris.join('|')}`,
          got: `${o.gotGate}:${o.topUris.join('|')}`,
          margin: o.topConfidence,
          pass: o.pass ? 1 : 0,
          tokens: null,
          cost_usd: 0,
          latency_ms: Math.round(o.latencyMs),
          iterations: 1,
        }))
      );
    } finally {
      evalStore.close();
    }
  }

  const report = {
    runId,
    split: splitArg,
    reranker: reranker.id,
    config,
    corpusStats: store.getStats(),
    summary: summarize(outcomes),
    failures: verbose
      ? outcomes.filter((o) => !o.pass || (o.expectedGate === 'HIT' && o.recallAt10 < 1))
      : outcomes
          .filter((o) => !o.pass || (o.expectedGate === 'HIT' && o.recallAt10 < 1))
          .map((o) => ({
            id: o.id,
            split: o.split,
            queryClass: o.queryClass,
            expectedGate: o.expectedGate,
            gotGate: o.gotGate,
            gateReason: o.gateReason,
            topConfidence: o.topConfidence,
            entityCoverage: o.entityCoverage,
            recallAt10: o.recallAt10,
            rr: o.rr,
            expectedUris: o.expectedUris,
            topUris: o.topUris,
          })),
  };

  process.stdout.write(`${JSON.stringify(report, null, 2)}\n`);
  store.close();
  await reranker.dispose();
  if (hasFlag('--enforce-gates') && !report.summary.allGatesPassed) {
    process.exit(1);
  }
}

main().catch((err) => {
  process.stderr.write(`${err instanceof Error ? err.stack : String(err)}\n`);
  process.exit(1);
});
