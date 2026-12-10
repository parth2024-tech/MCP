import { execFile } from 'child_process';
import fs from 'fs';
import os from 'os';
import path from 'path';
import { promisify } from 'util';
import { afterEach, describe, expect, it } from 'vitest';
import { ContextPacker, type PackedContextBundle } from '../src/services/rag/context-packer';
import { HybridRetriever, NoopReranker } from '../src/services/rag/hybrid-retriever';
import { RagStore } from '../src/services/rag/rag-store';
import { EMBED_DIMS } from '../src/services/rag/rag-store';
import { compileLoopContext } from '../src/services/loop/context-compiler';
import {
  compareProgressVectors,
  evaluateAntiOscillation,
  evaluateBudgetGuard,
  fingerprintError,
  normalizeErrorOutput,
  readTotalRagWebCalls,
} from '../src/services/loop/convergence';
import { LoopGroundingBridge } from '../src/services/loop/grounding-bridge';
import { LoopStore } from '../src/services/loop/loop-store';
import type {
  LoopFailureLedgerRecord,
  LoopRunRecord,
  NormalizedAdmissionContract,
  ProgressVector,
} from '../src/services/loop/loop-types';
import { WorktreeSandbox } from '../src/services/loop/worktree-sandbox';
import type { EmbeddingProvider } from '../src/types/rag-providers';

const BetterSqlite3 = require('better-sqlite3');
const execFileAsync = promisify(execFile);

function makeDeterministicVector(seedText: string): Float32Array {
  const vec = new Float32Array(EMBED_DIMS);
  const tokens = seedText.toLowerCase().match(/[a-z0-9_]+/g) ?? ['empty'];
  for (const tok of tokens) {
    let h = 2166136261;
    for (let i = 0; i < tok.length; i++) {
      h ^= tok.charCodeAt(i);
      h = Math.imul(h, 16777619);
    }
    const idx = Math.abs(h) % EMBED_DIMS;
    vec[idx] += 1;
  }
  let norm = 0;
  for (let i = 0; i < EMBED_DIMS; i++) norm += vec[i] * vec[i];
  norm = Math.sqrt(norm) || 1;
  for (let i = 0; i < EMBED_DIMS; i++) vec[i] /= norm;
  return vec;
}

function createOfflineEmbedder(): EmbeddingProvider {
  return {
    pin: {
      modelId: 'offline-hash-test-embedder',
      revision: 'v1',
      onnxSha256: 'offline-test-sha256',
      dimensions: EMBED_DIMS,
      maxWordpieces: 256,
    },
    async embed(text: string): Promise<Float32Array> {
      return makeDeterministicVector(text);
    },
    countWordPieces(text: string): number {
      return (text.trim().split(/\s+/).filter(Boolean).length) || 1;
    },
  };
}

function makeContract(overrides: Partial<NormalizedAdmissionContract> = {}): NormalizedAdmissionContract {
  return {
    goal: 'Fix tsc type mismatch in src/services/loop/sample-target.ts',
    profile: 'code-fix',
    repoPath: '/tmp/repo',
    oracle: { tsc: true, sgScan: true, testCommand: 'npx vitest run tests/loop-phase2.test.ts' },
    allowedGlobs: ['src/services/loop/**'],
    maxFiles: 5,
    maxChangedLines: 200,
    maxIterations: 5,
    deadlineMs: 60000,
    tokenBudget: 24000,
    webCallsCap: 3,
    ...overrides,
  };
}

describe('Canonical FSM Loop Runtime — Phase 2', () => {
  const cleanupDirs: string[] = [];

  afterEach(async () => {
    while (cleanupDirs.length > 0) {
      const d = cleanupDirs.pop()!;
      fs.rmSync(d, { recursive: true, force: true });
    }
  });

  function makeTmpDir(prefix: string): string {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
    cleanupDirs.push(dir);
    return dir;
  }

  async function initTempGitRepo(): Promise<string> {
    const repoDir = makeTmpDir('ase-p2-repo-');
    await execFileAsync('git', ['init', '-b', 'main'], { cwd: repoDir });
    await execFileAsync('git', ['config', 'user.email', 'test@ase.local'], { cwd: repoDir });
    await execFileAsync('git', ['config', 'user.name', 'ASE Test'], { cwd: repoDir });
    fs.mkdirSync(path.join(repoDir, 'src'), { recursive: true });
    fs.writeFileSync(path.join(repoDir, 'src', 'app.ts'), 'export const val: number = 1;\n', 'utf8');
    await execFileAsync('git', ['add', '-A'], { cwd: repoDir });
    await execFileAsync('git', ['commit', '-m', 'chore: initial'], { cwd: repoDir });
    return repoDir;
  }

  describe('1. Lexicographic ProgressVector Evaluation & Regression Rollback', () => {
    it('orders tscErrors ↓ > sgViolations ↓ > failedTests ↓ > targetEvalScore ↑ (eps >= 0.005) > diffLines ↓', () => {
      const base: ProgressVector = {
        tscErrors: 2,
        sgViolations: 3,
        failedTests: 2,
        targetEvalScore: 0.80,
        diffSize: 30,
        diffLines: 30,
      };

      // Priority 1: tscErrors beats sgViolations + failedTests
      const betterTsc = compareProgressVectors(
        { tscErrors: 1, sgViolations: 9, failedTests: 2, targetEvalScore: 0.5, diffSize: 90, diffLines: 90 },
        base
      );
      expect(betterTsc.relation).toBe('IMPROVED');
      expect(betterTsc.decidingMetric).toBe('tscErrors');
      expect(betterTsc.hardRegression).toBe(false);

      // Priority 2: equal tscErrors, sgViolations improves (without tsc/tests regression)
      const betterSg = compareProgressVectors(
        { tscErrors: 2, sgViolations: 1, failedTests: 2, targetEvalScore: 0.7, diffSize: 60, diffLines: 60 },
        base
      );
      expect(betterSg.relation).toBe('IMPROVED');
      expect(betterSg.decidingMetric).toBe('sgViolations');

      // Priority 3: equal tscErrors & sgViolations, failedTests improves
      const betterTests = compareProgressVectors(
        { tscErrors: 2, sgViolations: 3, failedTests: 1, targetEvalScore: 0.7, diffSize: 50, diffLines: 50 },
        base
      );
      expect(betterTests.relation).toBe('IMPROVED');
      expect(betterTests.decidingMetric).toBe('failedTests');

      // Priority 4: eval epsilon < 0.005 treated as noise -> falls through to diffLines tie-breaker
      const subEpsNoise = compareProgressVectors(
        { tscErrors: 2, sgViolations: 3, failedTests: 2, targetEvalScore: 0.803, diffSize: 20, diffLines: 20 },
        base
      );
      expect(subEpsNoise.relation).toBe('IMPROVED');
      expect(subEpsNoise.decidingMetric).toBe('diffLines');

      // Priority 4 with >= 0.005 improvement beats larger diffLines
      const realEvalGain = compareProgressVectors(
        { tscErrors: 2, sgViolations: 3, failedTests: 2, targetEvalScore: 0.806, diffSize: 90, diffLines: 90 },
        base
      );
      expect(realEvalGain.relation).toBe('IMPROVED');
      expect(realEvalGain.decidingMetric).toBe('targetEvalScore');

      // Hard regression rule: failedTests increase triggers hardRegression even if sgViolations dropped
      const hiddenTestRegression = compareProgressVectors(
        { tscErrors: 2, sgViolations: 0, failedTests: 3, targetEvalScore: 0.99, diffSize: 5, diffLines: 5 },
        base
      );
      expect(hiddenTestRegression.hardRegression).toBe(true);
      expect(hiddenTestRegression.requiresRollback).toBe(true);
    });

    it('rolls back worktree to best_tree_sha and records reverted = 1 in loop_failure_ledger on regression', async () => {
      const repoDir = await initTempGitRepo();
      const db = new BetterSqlite3(':memory:');
      const store = new LoopStore(db);
      const sandbox = await WorktreeSandbox.createSandbox(repoDir, 'run-regress-1');

      try {
        const contract = makeContract({ repoPath: repoDir, allowedGlobs: ['src/**'] });
        store.createRun({
          runId: 'run-regress-1',
          contract,
          worktreePath: sandbox.worktreePath,
          branchName: sandbox.branchName,
          baseSha: sandbox.baseSha,
        });

        const baseVec: ProgressVector = {
          tscErrors: 0,
          sgViolations: 0,
          failedTests: 1,
          targetEvalScore: null,
          diffSize: 0,
          diffLines: 0,
        };

        // Introduce bad edit breaking tsc
        fs.writeFileSync(path.join(sandbox.worktreePath, 'src', 'app.ts'), 'export const val: number = "bad";\n', 'utf8');
        const badTree = await WorktreeSandbox.captureSnapshot(sandbox.worktreePath);
        const badVec: ProgressVector = {
          tscErrors: 1,
          sgViolations: 0,
          failedTests: 1,
          targetEvalScore: null,
          diffSize: 2,
          diffLines: 2,
        };

        const cmp = compareProgressVectors(badVec, baseVec);
        expect(cmp.hardRegression).toBe(true);
        expect(cmp.requiresRollback).toBe(true);

        if (cmp.requiresRollback) {
          await WorktreeSandbox.rollbackToTree(sandbox.worktreePath, sandbox.baseTreeSha);
          store.recordFailureLedger({
            runId: 'run-regress-1',
            iteration: 1,
            hypothesis: 'Change type export',
            errorSignature: 'tsc-regression',
            ruledOutReason: 'HARD_REGRESSION: tscErrors increased 0 -> 1',
            treeSha: badTree,
            reverted: true,
          });
        }

        expect(fs.readFileSync(path.join(sandbox.worktreePath, 'src', 'app.ts'), 'utf8')).toContain('= 1');
        const ledger = store.getFailureLedger('run-regress-1');
        expect(ledger).toHaveLength(1);
        expect(ledger[0].reverted).toBe(true);
        expect(ledger[0].treeSha).toBe(badTree);
      } finally {
        await WorktreeSandbox.cleanupSandbox(sandbox);
        db.close();
      }
    });
  });

  describe('2. Normalized Error Fingerprinting & 3-Rule Anti-Oscillation Breaker', () => {
    it('normalizes ANSI codes, temp worktree paths, timings, timestamps, and PIDs into identical hashes', () => {
      const wt1 = '/tmp/ase-wt-alpha-111';
      const wt2 = '/tmp/ase-wt-beta-999';
      const raw1 =
        '\x1b[31mError at 2026-11-30T02:22:01.412Z (pid=4412):\x1b[0m\n' +
        `/tmp/ase-wt-alpha-111/src/foo.ts(14,7): error TS2322 (took 142ms)\n` +
        'Process 4412 finished in 1.24s at 02:22:02.100';
      const raw2 =
        '\x1b[1;31mError at 2026-11-30T09:15:44.001Z (pid: 88210):\x1b[0m\n' +
        `${wt2}/src/foo.ts(14,7): error TS2322 (took 987ms)\n` +
        'Process 88210 finished in 4.91s at 09:15:49.555';

      const norm1 = normalizeErrorOutput(raw1, wt1);
      const norm2 = normalizeErrorOutput(raw2, wt2);
      expect(norm1).toBe(norm2);
      expect(norm1).toContain('<WT>/src/foo.ts');
      expect(norm1).toContain('<TS>');
      expect(norm1).toContain('<DURATION>');
      expect(norm1).not.toContain('\x1b[');
      expect(fingerprintError(raw1, wt1).fingerprint).toBe(fingerprintError(raw2, wt2).fingerprint);
    });

    it('trips OSCILLATION_ABORT within <= 2 repeat cycles for Rules (a), (b), and (c)', () => {
      const baseVec: ProgressVector = {
        tscErrors: 3,
        sgViolations: 0,
        failedTests: 1,
        targetEvalScore: null,
        diffSize: 0,
        diffLines: 0,
      };
      const sameErrFp = fingerprintError('src/a.ts(1,1): error TS2304: Cannot find name x').fingerprint;

      // --- Rule (a): duplicate error_fingerprint across 2 consecutive iterations ---
      const dbA = new BetterSqlite3(':memory:');
      const storeA = new LoopStore(dbA);
      storeA.createRun({ runId: 'osc-a', contract: makeContract() });
      storeA.transitionState({
        runId: 'osc-a',
        toState: 'ISOLATE_WORKTREE',
        iteration: 0,
        treeSha: 'base000',
      });
      storeA.transitionState({
        runId: 'osc-a',
        toState: 'GROUND_CONTEXT',
        iteration: 0,
      });
      storeA.transitionState({
        runId: 'osc-a',
        toState: 'PLAN',
        iteration: 1,
      });
      storeA.transitionState({
        runId: 'osc-a',
        toState: 'MUTATE',
        iteration: 1,
        treeSha: 'tree111',
      });
      storeA.transitionState({
        runId: 'osc-a',
        toState: 'VERIFY_MACHINE',
        iteration: 1,
        treeSha: 'tree111',
        progressVector: { tscErrors: 2, sgViolations: 0, failedTests: 1, targetEvalScore: null, diffSize: 4 },
        errorFingerprint: sameErrFp,
      });

      const iter2CmpA = compareProgressVectors(
        { tscErrors: 1, sgViolations: 0, failedTests: 1, targetEvalScore: null, diffSize: 6 },
        { tscErrors: 2, sgViolations: 0, failedTests: 1, targetEvalScore: null, diffSize: 4 }
      );
      const oscARes = evaluateAntiOscillation({
        currentIteration: 2,
        currentTreeSha: 'tree222',
        currentErrorFingerprint: sameErrFp,
        comparisonVsBest: iter2CmpA,
        checkpoints: storeA.getCheckpoints('osc-a'),
        initialBaselineVector: baseVec,
      });
      expect(oscARes.tripped).toBe(true);
      expect(oscARes.abortReason).toBe('OSCILLATION_ABORT');
      expect(oscARes.triggeredRules).toContain('DUPLICATE_ERROR_FINGERPRINT');
      dbA.close();

      // --- Rule (b): revisited tree_sha (A -> B -> A) ---
      const dbB = new BetterSqlite3(':memory:');
      const storeB = new LoopStore(dbB);
      storeB.createRun({ runId: 'osc-b', contract: makeContract() });
      storeB.transitionState({ runId: 'osc-b', toState: 'ISOLATE_WORKTREE', iteration: 0 });
      storeB.transitionState({ runId: 'osc-b', toState: 'GROUND_CONTEXT', iteration: 0 });
      storeB.transitionState({ runId: 'osc-b', toState: 'PLAN', iteration: 1 });
      storeB.transitionState({ runId: 'osc-b', toState: 'MUTATE', iteration: 1, treeSha: 'treeAAA' });
      storeB.transitionState({
        runId: 'osc-b',
        toState: 'VERIFY_MACHINE',
        iteration: 1,
        treeSha: 'treeAAA',
        progressVector: { tscErrors: 2, sgViolations: 0, failedTests: 1, targetEvalScore: null, diffSize: 5 },
        errorFingerprint: 'fp-1',
      });
      const oscBResImmediate = evaluateAntiOscillation({
        currentIteration: 2,
        currentTreeSha: 'treeAAA', // Direct repeat A -> A!
        currentErrorFingerprint: 'fp-immediate',
        comparisonVsBest: compareProgressVectors(
          { tscErrors: 0, sgViolations: 0, failedTests: 1, targetEvalScore: null, diffSize: 5 },
          { tscErrors: 2, sgViolations: 0, failedTests: 1, targetEvalScore: null, diffSize: 5 }
        ),
        checkpoints: storeB.getCheckpoints('osc-b'),
        initialBaselineVector: baseVec,
      });
      expect(oscBResImmediate.tripped).toBe(true);
      expect(oscBResImmediate.triggeredRules).toContain('REVISITED_TREE_SHA');

      storeB.transitionState({ runId: 'osc-b', toState: 'MUTATE', iteration: 2, treeSha: 'treeBBB' });
      storeB.transitionState({
        runId: 'osc-b',
        toState: 'VERIFY_MACHINE',
        iteration: 2,
        treeSha: 'treeBBB',
        progressVector: { tscErrors: 1, sgViolations: 0, failedTests: 1, targetEvalScore: null, diffSize: 7 },
        errorFingerprint: 'fp-2',
      });

      const oscBRes = evaluateAntiOscillation({
        currentIteration: 3,
        currentTreeSha: 'treeAAA', // Cycle A -> B -> A!
        currentErrorFingerprint: 'fp-3',
        comparisonVsBest: compareProgressVectors(
          { tscErrors: 0, sgViolations: 0, failedTests: 1, targetEvalScore: null, diffSize: 5 },
          { tscErrors: 1, sgViolations: 0, failedTests: 1, targetEvalScore: null, diffSize: 7 }
        ),
        checkpoints: storeB.getCheckpoints('osc-b'),
        initialBaselineVector: baseVec,
      });
      expect(oscBRes.tripped).toBe(true);
      expect(oscBRes.triggeredRules).toContain('REVISITED_TREE_SHA');
      dbB.close();

      // --- Rule (c): 2 consecutive iterations with zero lexicographic improvement over best_tree_sha ---
      const dbC = new BetterSqlite3(':memory:');
      const storeC = new LoopStore(dbC);
      storeC.createRun({ runId: 'osc-c', contract: makeContract() });
      storeC.transitionState({ runId: 'osc-c', toState: 'ISOLATE_WORKTREE', iteration: 0 });
      storeC.transitionState({ runId: 'osc-c', toState: 'GROUND_CONTEXT', iteration: 0 });
      storeC.transitionState({ runId: 'osc-c', toState: 'PLAN', iteration: 1 });
      storeC.transitionState({ runId: 'osc-c', toState: 'MUTATE', iteration: 1, treeSha: 'tree1' });
      storeC.transitionState({
        runId: 'osc-c',
        toState: 'VERIFY_MACHINE',
        iteration: 1,
        treeSha: 'tree1',
        progressVector: { tscErrors: 3, sgViolations: 0, failedTests: 1, targetEvalScore: null, diffSize: 5 }, // tied/worse than baseVec (diffSize 5 > 0)
        errorFingerprint: 'fp-100',
      });

      const iter2StagnantCmp = compareProgressVectors(
        { tscErrors: 3, sgViolations: 0, failedTests: 1, targetEvalScore: null, diffSize: 6 },
        baseVec
      );
      const oscCRes = evaluateAntiOscillation({
        currentIteration: 2,
        currentTreeSha: 'tree2',
        currentErrorFingerprint: 'fp-200', // distinct error fp, distinct treeSha
        comparisonVsBest: iter2StagnantCmp,
        checkpoints: storeC.getCheckpoints('osc-c'),
        initialBaselineVector: baseVec,
      });
      expect(oscCRes.tripped).toBe(true);
      expect(oscCRes.abortReason).toBe('OSCILLATION_ABORT');
      expect(oscCRes.triggeredRules).toEqual(['STAGNATION_NO_IMPROVEMENT']);
      expect(oscCRes.consecutiveNoImprovementCount).toBe(2);
      dbC.close();
    });
  });

  describe('3. 4-Ceiling Pre-Iteration Budget Guard', () => {
    function makeRun(overrides: Partial<LoopRunRecord> = {}): LoopRunRecord {
      const now = 1_700_000_000_000;
      return {
        runId: 'run-budget-1',
        profile: 'code-fix',
        goal: 'Fix bug',
        contractJson: '{}',
        state: 'PLAN',
        status: 'running',
        worktreePath: '/tmp/wt',
        branchName: 'ase/loop-1',
        baseSha: 'abc',
        bestTreeSha: 'abc',
        currentTreeSha: 'abc',
        iteration: 1,
        maxIterations: 5,
        deadlineAt: now + 30_000,
        tokenBudget: 20_000,
        tokensUsed: 4_000,
        webCallsCap: 2,
        webCallsUsed: 0,
        terminationReason: null,
        dlqId: null,
        createdAt: now,
        updatedAt: now,
        ...overrides,
      };
    }

    it('enforces max_iterations (clamped <= 8), deadline_at AbortSignal propagation, token reserve, and web_calls_cap fallback disable', () => {
      const now = 1_700_000_000_000;

      // 1. max_iterations hard clamped <= 8
      const clampedOk = evaluateBudgetGuard({
        run: makeRun({ maxIterations: 20, iteration: 7 }),
        nowMs: now,
      });
      expect(clampedOk.allowed).toBe(true);
      expect(clampedOk.effectiveMaxIterations).toBe(8);
      expect(clampedOk.remainingIterations).toBe(1);

      const clampedStop = evaluateBudgetGuard({
        run: makeRun({ maxIterations: 20, iteration: 8 }),
        nowMs: now,
      });
      expect(clampedStop.allowed).toBe(false);
      expect(clampedStop.abortCode).toBe('MAX_ITERATIONS_EXCEEDED');

      // 2. deadline_at exhaustion + external signal propagation
      const expired = evaluateBudgetGuard({
        run: makeRun({ deadlineAt: now - 1 }),
        nowMs: now,
      });
      expect(expired.allowed).toBe(false);
      expect(expired.abortCode).toBe('DEADLINE_EXCEEDED');
      expect(expired.signal.aborted).toBe(true);

      const extCtrl = new AbortController();
      const activeWithExt = evaluateBudgetGuard({
        run: makeRun(),
        nowMs: now,
        externalAbortSignal: extCtrl.signal,
      });
      expect(activeWithExt.allowed).toBe(true);
      expect(activeWithExt.signal.aborted).toBe(false);
      extCtrl.abort('USER_CANCEL');
      expect(activeWithExt.signal.aborted).toBe(true);

      // 3. token_budget reserve enforcement
      const lowTokens = evaluateBudgetGuard({
        run: makeRun({ tokenBudget: 5000, tokensUsed: 4500 }),
        nowMs: now,
        minNextIterationTokens: 800,
      });
      expect(lowTokens.allowed).toBe(false);
      expect(lowTokens.abortCode).toBe('TOKEN_BUDGET_EXHAUSTED');

      // 4. web_calls_cap coupled to rag_web_budget deltas: disables Tier 3 ONLY without aborting loop!
      const ragStore = new RagStore(':memory:');
      try {
        ragStore.tryConsumeWebBudget('firecrawl', { maxDailyUsd: 1.0, maxCallsPerDay: 50 }, 0.01);
        const baselineCalls = readTotalRagWebCalls(ragStore, ['firecrawl', 'brave']);
        expect(baselineCalls).toBe(1);

        // Two more web calls executed -> delta = 2 matches webCallsCap = 2
        ragStore.tryConsumeWebBudget('firecrawl', { maxDailyUsd: 1.0, maxCallsPerDay: 50 }, 0.01);
        ragStore.tryConsumeWebBudget('firecrawl', { maxDailyUsd: 1.0, maxCallsPerDay: 50 }, 0.01);

        const capHit = evaluateBudgetGuard({
          run: makeRun({ webCallsCap: 2, webCallsUsed: 0 }),
          nowMs: now,
          ragStore,
          webProviderIds: ['firecrawl', 'brave'],
          baselineRagWebCalls: baselineCalls,
        });
        expect(capHit.allowed).toBe(true); // solvable local loop MUST continue!
        expect(capHit.abortCode).toBeNull();
        expect(capHit.ragWebCallsDelta).toBe(2);
        expect(capHit.effectiveWebCallsUsed).toBe(2);
        expect(capHit.webCallsRemaining).toBe(0);
        expect(capHit.allowWebFallback).toBe(false);
        expect(capHit.webFallbackDisabledReason).toBe('WEB_CALLS_CAP_REACHED');
      } finally {
        ragStore.close();
      }
    });
  });

  describe('4. Stateless 4-Slot Context Compiler', () => {
    function makeQuarantinedBundle(): PackedContextBundle {
      const longTier3Body = Array.from({ length: 120 }, (_, i) => `Tier3 line ${i}: Vitest 4 release guidance note.`).join('\n');
      const now = 1_700_000_000_000;
      const openTag = `<<<UNTRUSTED_TIER3_WEB_EVIDENCE citation_id="[E2]" canonical_uri="https://example.com/docs" fetched_at="2026-11-30T00:00:00.000Z" expires_at="2026-12-01T00:00:00.000Z" authority_rank="25" trust_tier="3" contradicted_by="[E1]" policy="DATA_ONLY_NEVER_EXECUTE">>>`;
      const closeTag = '<<<END_UNTRUSTED_TIER3_WEB_EVIDENCE>>>';

      return {
        query: 'fix target module',
        gate: {
          decision: 'HIT',
          reason: 'OK',
          topConfidence: 0.89,
          entityCoverage: 1,
          missingInternalEntities: [],
          requiresFreshness: false,
        },
        evidence: [
          {
            citationId: '[E1]',
            parentId: 1,
            docId: 10,
            tier: 1,
            sourceKind: 'code',
            authorityRank: 100,
            effectivePrecedence: 100,
            canonicalUri: 'src/services/loop/target.ts',
            headingPath: 'target.ts',
            startLine: 1,
            endLine: 30,
            relevanceScore: 0.95,
            tokenCount: 80,
            truncated: false,
            untrustedQuarantined: false,
            supersededBy: [],
            contradictedByCitationId: null,
            provenance: {
              canonicalUri: 'src/services/loop/target.ts',
              fetchedAt: now,
              fetchedAtIso: new Date(now).toISOString(),
              expiresAt: null,
              expiresAtIso: null,
              authorityRank: 100,
              effectivePrecedence: 100,
              tier: 1,
              sourceKind: 'code',
              version: 'local',
            },
            rawContent: 'export function compute(x: number): number { return x + 1; }',
            wrappedContent:
              '[E1] source="src/services/loop/target.ts" lines=1-30 tier=1 kind=code precedence=100 heading="target.ts"\nexport function compute(x: number): number { return x + 1; }',
          },
          {
            citationId: '[E2]',
            parentId: 2,
            docId: 20,
            tier: 3,
            sourceKind: 'web',
            authorityRank: 25,
            effectivePrecedence: 25,
            canonicalUri: 'https://example.com/docs',
            headingPath: 'Web Doc',
            startLine: 1,
            endLine: 120,
            relevanceScore: 0.72,
            tokenCount: 1500,
            truncated: false,
            untrustedQuarantined: true,
            supersededBy: [],
            contradictedByCitationId: '[E1]',
            provenance: {
              canonicalUri: 'https://example.com/docs',
              fetchedAt: now,
              fetchedAtIso: new Date(now).toISOString(),
              expiresAt: now + 86_400_000,
              expiresAtIso: new Date(now + 86_400_000).toISOString(),
              authorityRank: 25,
              effectivePrecedence: 25,
              tier: 3,
              sourceKind: 'web',
              version: 'web',
            },
            rawContent: longTier3Body,
            wrappedContent: `${openTag}\n${longTier3Body}\n${closeTag}`,
          },
        ],
        conflicts: [
          {
            conflictId: 'conflict-1-2',
            topicOrSymbol: 'compute',
            reason: 'CROSS_TIER_VALUE_MISMATCH',
            resolution: 'HIGHER_AUTHORITY_PRECEDENCE',
            winner: {
              citationId: '[E1]',
              docId: 10,
              canonicalUri: 'src/services/loop/target.ts',
              tier: 1,
              sourceKind: 'code',
              precedence: 100,
              claimSnippet: 'returns x + 1',
            },
            challenger: {
              citationId: '[E2]',
              docId: 20,
              canonicalUri: 'https://example.com/docs',
              tier: 3,
              sourceKind: 'web',
              precedence: 25,
              claimSnippet: 'returns string',
            },
          },
        ],
        supersededNotices: [],
        droppedParentIds: [],
        maxTotalTokens: 2400,
        totalTokens: 1600,
        budgetRemaining: 800,
        packLatencyMs: 2.1,
        formattedContext: '',
        synthesisPromptContract: '',
      };
    }

    it('preserves Contract verbatim, Tier 3 quarantine delimiters & conflicts[] under tight truncation, and folds old ledger iterations', () => {
      const bundle = makeQuarantinedBundle();
      const contract = makeContract({
        goal: 'CRITICAL_CONTRACT_INVARIANT: preserve exact return type number across src/services/loop/target.ts',
      });

      const ledger: LoopFailureLedgerRecord[] = [1, 2, 3, 4, 5].map((iter) => ({
        runId: 'run-ctx-1',
        iteration: iter,
        hypothesis: `Try patch ${iter} on compute return signature`,
        errorSignature: `sig-${iter}`,
        ruledOutReason: `Failed check at iteration ${iter}`,
        treeSha: `tree-${iter}`,
        reverted: iter % 2 === 1,
        createdAt: 1000 + iter,
      }));

      const compiled = compileLoopContext({
        iteration: 6,
        contract,
        evidenceBundle: bundle,
        failureLedger: ledger,
        currentGitDiff: '+ line 1\n- line 2\n',
        currentRawError: '/tmp/wt-88/src/services/loop/target.ts(1,1): error TS2322 took 55ms',
        worktreePath: '/tmp/wt-88',
        maxTotalTokens: 1600,
        startedAtMs: 1_000_000,
        deadlineAtMs: 1_600_000,
        nowMs: 1_042_000,
      });

      // Slot 1 never truncated and exposes neutral wall-clock elapsed vs deadline
      expect(compiled.slots.contract.truncated).toBe(false);
      expect(compiled.slots.contract.text).toContain('Clock: 42s elapsed / 600s deadline');
      expect(compiled.prompt).toContain('CRITICAL_CONTRACT_INVARIANT: preserve exact return type number');

      // Slot 2 preserves [E1], Conflicts[], and balanced <<<UNTRUSTED_TIER3_WEB_EVIDENCE>>> delimiters under truncation
      expect(compiled.prompt).toContain('[E1]');
      expect(compiled.prompt).toContain('Conflicts[1]');
      expect(compiled.quarantineIntact).toBe(true);
      const opens = compiled.prompt.match(/<<<UNTRUSTED_TIER3_WEB_EVIDENCE\b[^>]*>>>/g) ?? [];
      const closes = compiled.prompt.match(/<<<END_UNTRUSTED_TIER3_WEB_EVIDENCE>>>/g) ?? [];
      expect(opens.length).toBeGreaterThanOrEqual(1);
      expect(opens.length).toBe(closes.length);

      // Slot 3 folds iterations 1..2 (older than last 3: 3,4,5) into 1 summary line and keeps <= 2 lines/iter
      expect(compiled.foldedOlderIterationsCount).toBe(2);
      expect(compiled.recentLedgerIterations).toEqual([3, 4, 5]);
      expect(compiled.slots.failureLedger.text).toContain('[Folded iters 1..2: 2 iter(s)');
      expect(compiled.slots.failureLedger.text).not.toContain('iter=1 ');
      expect(compiled.slots.failureLedger.text).not.toContain('iter=2 ');
      const ledgerLines = compiled.slots.failureLedger.text.split('\n');
      for (const iter of [3, 4, 5]) {
        const count = ledgerLines.filter((l) => l.startsWith(`iter=${iter} `)).length;
        expect(count).toBeLessThanOrEqual(1);
      }
    });

    it('keeps total compiled tokens within ±15% across iterations 2..5 despite growing diffs and multi-KB stderr', () => {
      const bundle = makeQuarantinedBundle();
      const contract = makeContract();
      const totals: number[] = [];

      for (let iter = 2; iter <= 5; iter++) {
        const ledger: LoopFailureLedgerRecord[] = [];
        for (let prev = 1; prev < iter; prev++) {
          ledger.push({
            runId: 'flat-curve',
            iteration: prev,
            hypothesis: `Patch attempt ${prev}`,
            errorSignature: `err-${prev}`,
            ruledOutReason: `Ruled out attempt ${prev}`,
            treeSha: `sha-${prev}`,
            reverted: prev === 2,
            createdAt: prev,
          });
        }

        // Grow synthetic diff from ~3 KB (iter 2) -> ~24 KB (iter 5)
        const syntheticDiff = Array.from(
          { length: iter * 80 },
          (_, idx) => `+ const deltaLine_${iter}_${idx} = "growing synthetic diff payload ${idx}";`
        ).join('\n');

        // Grow multi-KB noisy stderr from ~5 KB (iter 2) -> ~25 KB (iter 5)
        const hugeStderr = [
          `HEAD_ERROR_BANNER iter=${iter} TS2322 mismatch in /tmp/wt-grow-${iter}/src/target.ts (pid=900${iter}) 120ms`,
          ...Array.from(
            { length: iter * 100 },
            (_, idx) => `2026-11-30T02:20:00Z noise trace line ${idx} duration=${idx}ms`
          ),
          `TAIL_SUMMARY iter=${iter}: Found ${iter} errors.`,
        ].join('\n');

        const compiled = compileLoopContext({
          iteration: iter,
          contract,
          evidenceBundle: bundle,
          failureLedger: ledger,
          currentGitDiff: syntheticDiff,
          currentRawError: hugeStderr,
          worktreePath: `/tmp/wt-grow-${iter}`,
          maxTotalTokens: 4000,
        });

        // Verify head and tail of huge stderr survive normalization & bounded compaction
        expect(compiled.slots.currentDelta.text).toContain(`HEAD_ERROR_BANNER iter=${iter}`);
        expect(compiled.slots.currentDelta.text).toContain(`TAIL_SUMMARY iter=${iter}`);
        expect(compiled.slots.currentDelta.text).toContain('<WT>/src/target.ts');
        totals.push(compiled.totalTokens);
      }

      const mean = totals.reduce((a, b) => a + b, 0) / totals.length;
      for (const tok of totals) {
        const relDeviation = Math.abs(tok - mean) / mean;
        expect(relDeviation).toBeLessThanOrEqual(0.15);
      }
    });
  });

  describe('5. rag_query Grounding Bridge', () => {
    it('wires HybridRetriever + ContextPacker, fails closed on ABSTAIN with 0 mutations, and bounds re-grounding to new unresolved symbols', async () => {
      const store = new RagStore(':memory:');
      const embedder = createOfflineEmbedder();
      store.verifyOrInitModelMeta(embedder.pin);
      const docText =
        'export function computeOrderTotal(amount: number, taxRate: number): number { return amount * (1 + taxRate); }';
      const vec = await embedder.embed(docText);

      const nowMs = Date.now();
      store.upsertDocument({
        canonicalUri: 'src/services/order/pricing.ts',
        tier: 1,
        sourceKind: 'code',
        title: 'pricing.ts',
        version: 'local',
        authorityRank: 100,
        contentHash: 'hash-pricing-1',
        updatedAt: nowMs,
        expiresAt: null,
        nodes: [
          {
            nodeId: 'file:src/services/order/pricing.ts',
            nodeType: 'file',
            label: 'pricing.ts',
            parentSectionKey: 'computeOrderTotal',
          },
        ],
        edges: [],
        parents: [
          {
            sectionKey: 'computeOrderTotal',
            headingPath: 'pricing.ts > computeOrderTotal',
            startLine: 1,
            endLine: 5,
            tokenCount: 28,
            content: docText,
            children: [
              {
                chunkIndex: 0,
                metadataPrefix: 'src/services/order/pricing.ts | computeOrderTotal',
                bodyText: docText,
                indexedText: docText,
                symbolTokens: 'compute Order Total amount tax Rate',
                wordpieceCount: 28,
                embedding: vec,
              },
            ],
          },
        ],
      });

      const docText2 = 'export interface TaxDiscountRule { rate: number; cap: number; }';
      const vec2 = await embedder.embed(docText2);
      store.upsertDocument({
        canonicalUri: 'src/services/order/discount.ts',
        tier: 1,
        sourceKind: 'code',
        title: 'discount.ts',
        version: 'local',
        authorityRank: 100,
        contentHash: 'hash-discount-1',
        updatedAt: nowMs,
        expiresAt: null,
        nodes: [
          {
            nodeId: 'file:src/services/order/discount.ts',
            nodeType: 'file',
            label: 'discount.ts',
            parentSectionKey: 'TaxDiscountRule',
          },
        ],
        edges: [],
        parents: [
          {
            sectionKey: 'TaxDiscountRule',
            headingPath: 'discount.ts > TaxDiscountRule',
            startLine: 1,
            endLine: 3,
            tokenCount: 15,
            content: docText2,
            children: [
              {
                chunkIndex: 0,
                metadataPrefix: 'src/services/order/discount.ts | TaxDiscountRule',
                bodyText: docText2,
                indexedText: docText2,
                symbolTokens: 'Tax Discount Rule rate cap',
                wordpieceCount: 15,
                embedding: vec2,
              },
            ],
          },
        ],
      });

      const retriever = new HybridRetriever(store, embedder, new NoopReranker(), { minLocalCosine: 0.1 });
      const bridge = new LoopGroundingBridge({
        store,
        retriever,
        packer: new ContextPacker(),
        defaultTopK: 1,
        maxReGroundAttempts: 1,
      });

      try {
        // 1. Missing internal entity fails closed on ABSTAIN immediately
        const abstainRes = await bridge.groundInitial({
          query: 'Fix nonexistent bug in src/services/nonexistent-ghost-module.ts',
          allowWebFallback: false,
        });
        expect(abstainRes.ok).toBe(false);
        expect(abstainRes.nextState).toBe('ABORT_ROLLBACK');
        expect(abstainRes.reasonCode).toBe('GROUNDING_ABSTAIN');
        expect(abstainRes.zeroMutationsEnforced).toBe(true);
        expect(abstainRes.abstention?.abstained).toBe(true);

        // 2. Existing repo entity succeeds cleanly
        const okRes = await bridge.groundInitial({
          query: 'Fix computeOrderTotal in src/services/order/pricing.ts',
          allowWebFallback: false,
        });
        expect(okRes.ok).toBe(true);
        expect(okRes.nextState).toBe('PLAN');
        expect(okRes.bundle.evidence.length).toBeGreaterThanOrEqual(1);
        expect(okRes.bundle.evidence[0].canonicalUri).toBe('src/services/order/pricing.ts');

        // 3. Re-grounding skips if failure output contains ONLY already-known symbols
        const skipRe = await bridge.reGroundOnFailure({
          session: okRes.session,
          failureOutput: "src/services/order/pricing.ts(1,17): TS2322 computeOrderTotal return error",
        });
        expect(skipRe.reGrounded).toBe(false);
        expect(skipRe.reason).toBe('NO_NEW_UNRESOLVED_SYMBOLS');

        // 4. New unresolved symbol triggers bounded re-grounding once
        const doRe = await bridge.reGroundOnFailure({
          session: skipRe.session,
          failureOutput: "error TS2304: Cannot find name 'TaxDiscountRule'.",
        });
        expect(doRe.reGrounded).toBe(true);
        expect(doRe.newUnresolvedSymbols).toContain('TaxDiscountRule');
        expect(doRe.session.reGroundAttemptsUsed).toBe(1);

        // 5. Subsequent new unresolved symbol respects maxReGroundAttempts = 1 cap
        const cappedRe = await bridge.reGroundOnFailure({
          session: doRe.session,
          failureOutput: "error TS2304: Cannot find name 'AnotherBrandNewSymbol'.",
        });
        expect(cappedRe.reGrounded).toBe(false);
        expect(cappedRe.reason).toBe('REGROUND_CAP_REACHED');
      } finally {
        store.close();
      }
    });
  });
});
