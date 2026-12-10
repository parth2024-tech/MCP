import { execFile } from 'child_process';
import fs from 'fs';
import os from 'os';
import path from 'path';
import { promisify } from 'util';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { DeadLetterQueue } from '../src/services/dead-letter-queue';
import { evaluateAdmission } from '../src/services/loop/admission-gate';
import { LoopStore } from '../src/services/loop/loop-store';
import { reconcileOrphanedLoops } from '../src/services/loop/recovery';
import { WorktreeSandbox } from '../src/services/loop/worktree-sandbox';
import { WorktreeManager } from '../src/services/worktree-manager';

// eslint-disable-next-line @typescript-eslint/no-require-imports
const Database = require('better-sqlite3');
// eslint-disable-next-line @typescript-eslint/no-require-imports
const OrchestrationDB = require('../src/services/orchestration-db');

const execFileAsync = promisify(execFile);

async function initTempGitRepo(): Promise<string> {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ase-loop-repo-'));
  const git = (args: string[]) =>
    execFileAsync('git', args, { cwd: dir, env: { ...process.env, LC_ALL: 'C' } });

  await git(['init', '-b', 'main']);
  await git(['config', 'user.email', 'test@ase.local']);
  await git(['config', 'user.name', 'ASE Test']);
  fs.mkdirSync(path.join(dir, 'src'), { recursive: true });
  fs.writeFileSync(path.join(dir, 'src', 'math.ts'), 'export function add(a: number, b: number): number {\n  return a + b;\n}\n');
  fs.writeFileSync(path.join(dir, 'README.md'), '# Test Repo\n');
  await git(['add', '-A']);
  await git(['commit', '-m', 'init']);
  return dir;
}

describe('Canonical FSM Loop Runtime — Phase 1', () => {
  const cleanupDirs: string[] = [];

  afterEach(() => {
    while (cleanupDirs.length > 0) {
      const d = cleanupDirs.pop();
      if (d) {
        try {
          fs.rmSync(d, { recursive: true, force: true });
        } catch {
          // Ignore temp cleanup races
        }
      }
    }
    try {
      OrchestrationDB.getInstance().close();
    } catch {
      // Ignore
    }
  });

  describe('1. DB Anchor, Pragmas & Redis-Offline Graceful Degradation', () => {
    it('anchors default orchestration.db to $ASE_HOME and enforces busy_timeout=5000, minThreads=0, and SQLite-only fallback', async () => {
      const tmpHome = fs.mkdtempSync(path.join(os.tmpdir(), 'ase-home-p1-'));
      cleanupDirs.push(tmpHome);

      const prevHome = process.env.ASE_HOME;
      const prevOrch = process.env.ASE_ORCHESTRATION_DB;
      try {
        process.env.ASE_HOME = tmpHome;
        delete process.env.ASE_ORCHESTRATION_DB;
        try {
          OrchestrationDB.getInstance().close();
        } catch {
          // Ignore
        }

        const orch = new OrchestrationDB();
        try {
          const expectedPath = path.join(tmpHome, 'orchestration.db');
          expect(orch._dbPath).toBe(expectedPath);
          expect(fs.existsSync(expectedPath)).toBe(true);
          expect(orch.getDB().pragma('busy_timeout', { simple: true })).toBe(5000);
          expect(orch.getDB().pragma('foreign_keys', { simple: true })).toBe(1);
          expect(orch._writePool.options.minThreads).toBe(0);

          // Force Redis offline and exercise locks + tasks + loops purely in SQLite
          orch.redis.status = 'close';
          orch._redisAvailable = false;
          expect(orch.isRedisAvailable()).toBe(false);

          const lock1 = await orch.acquireFileLock('src/a.ts', 'agent-1', 'task-1', 'exclusive', 30);
          expect(lock1.granted).toBe(true);
          const lock2 = await orch.acquireFileLock('src/a.ts', 'agent-2', 'task-2', 'exclusive', 30);
          expect(lock2.granted).toBe(false);

          await orch.createTask('t-offline', 'Offline Task', 'desc', [], [], [], 1);
          const claimed = await orch.claimTask('agent-1', []);
          expect(claimed?.id).toBe('t-offline');

          await orch.runTaskLoop('t-offline', 'agent-1', 1, 'CORE_IMPLEMENTATION', 'Correctness', { ok: true }, 10, 20);
          const loopState = await orch.getLoopState('t-offline');
          expect(loopState.taskLoops).toHaveLength(1);
          expect(loopState.taskLoops[0].loop_number).toBe(1);

          const completed = await orch.completeTask('t-offline', 'agent-1', 'completed', { ok: true });
          expect(completed.status).toBe('completed');

          const rel = await orch.releaseFileLock('src/a.ts', 'agent-1');
          expect(rel.released).toBe(true);
        } finally {
          orch.close();
        }
      } finally {
        if (prevHome === undefined) delete process.env.ASE_HOME;
        else process.env.ASE_HOME = prevHome;
        if (prevOrch === undefined) delete process.env.ASE_ORCHESTRATION_DB;
        else process.env.ASE_ORCHESTRATION_DB = prevOrch;
      }
    });

    it('configures DeadLetterQueue with busy_timeout=5000, foreign_keys=ON, and structured handoff persistence', () => {
      const dlqDbPath = path.join(os.tmpdir(), `ase-dlq-p1-${Date.now()}.db`);
      cleanupDirs.push(dlqDbPath);
      const dlq = new DeadLetterQueue(dlqDbPath);
      try {
        const raw = (dlq as unknown as { db: typeof Database.prototype }).db;
        expect(raw.pragma('busy_timeout', { simple: true })).toBe(5000);
        expect(raw.pragma('foreign_keys', { simple: true })).toBe(1);

        const id = dlq.enqueueLoopHandoff({
          runId: 'run-dlq-1',
          reasonCode: 'OSCILLATION_ABORT',
          message: 'Same error repeated twice',
          fingerprint: 'fp-abc',
          handoff: { rootBlocker: 'TS2322 mismatch', missingDecision: 'Choose overload return type' },
        });
        expect(id).toBeTypeOf('number');
        const row = raw.prepare('SELECT error_code, handoff_json FROM dead_letters WHERE id = ?').get(id) as {
          error_code: string;
          handoff_json: string;
        };
        expect(row.error_code).toBe('OSCILLATION_ABORT');
        expect(JSON.parse(row.handoff_json).rootBlocker).toBe('TS2322 mismatch');
      } finally {
        dlq.close();
      }
    });
  });

  describe('2. LoopStore Schema, Unix ms Timestamps, & State/Status Coupling', () => {
    let store: LoopStore;

    beforeEach(() => {
      const db = new Database(':memory:');
      store = new LoopStore(db);
    });

    it('creates loop_* tables with Unix ms timestamps, enforces coupled status/state CHECK constraints, and logs atomic checkpoints', () => {
      const nowMs = 1_796_000_000_123;
      const run = store.createRun({
        runId: 'run-1',
        contract: {
          goal: 'Fix add() signature in src/math.ts',
          profile: 'code-fix',
          repoPath: '/tmp/repo',
          oracle: { tsc: true, testCommand: 'npx vitest run tests/math.test.ts' },
          allowedGlobs: ['src/math.ts'],
          maxFiles: 5,
          maxChangedLines: 100,
          maxIterations: 5,
          deadlineMs: 60_000,
          tokenBudget: 12_000,
          webCallsCap: 2,
        },
        nowMs,
      });

      expect(run.createdAt).toBe(nowMs);
      expect(run.deadlineAt).toBe(nowMs + 60_000);
      expect(run.status).toBe('running');
      expect(run.state).toBe('ADMIT');

      // Illegal coupled CHECK test: cannot put terminal state into status='running'
      expect(() =>
        store.rawDb
          .prepare("UPDATE loop_runs SET state = 'CONVERGED', status = 'running' WHERE run_id = ?")
          .run('run-1')
      ).toThrow(/CHECK constraint/);

      // Illegal FSM transition test
      expect(() =>
        store.transitionState({ runId: 'run-1', toState: 'MUTATE', nowMs: nowMs + 10 })
      ).toThrow(/Illegal FSM transition/);

      // Legal path -> ISOLATE_WORKTREE -> GROUND_CONTEXT -> PLAN -> MUTATE -> VERIFY_MACHINE -> REVIEW_INDEPENDENT -> CONVERGED
      store.transitionState({
        runId: 'run-1',
        toState: 'ISOLATE_WORKTREE',
        worktreePath: '/tmp/wt',
        branchName: 'loop/run-1',
        baseSha: 'abc123',
        bestTreeSha: 'tree0',
        nowMs: nowMs + 100,
      });
      store.transitionState({ runId: 'run-1', toState: 'GROUND_CONTEXT', nowMs: nowMs + 200 });
      store.transitionState({ runId: 'run-1', toState: 'PLAN', iteration: 1, nowMs: nowMs + 300 });
      store.transitionState({ runId: 'run-1', toState: 'MUTATE', iteration: 1, tokensDelta: 450, nowMs: nowMs + 400 });
      store.transitionState({
        runId: 'run-1',
        toState: 'VERIFY_MACHINE',
        currentTreeSha: 'tree1',
        progressVector: { tscErrors: 0, sgViolations: 0, failedTests: 0, targetEvalScore: null, diffSize: 4 },
        nowMs: nowMs + 500,
      });
      store.transitionState({ runId: 'run-1', toState: 'REVIEW_INDEPENDENT', nowMs: nowMs + 600 });
      const converged = store.transitionState({
        runId: 'run-1',
        toState: 'CONVERGED',
        bestTreeSha: 'tree1',
        terminationReason: 'ALL_GATES_PASSED',
        nowMs: nowMs + 700,
      });

      expect(converged.status).toBe('converged');
      expect(converged.tokensUsed).toBe(450);
      expect(store.getCheckpoints('run-1').length).toBe(8);
    });
  });

  describe('3. Strict Admission Control Gate', () => {
    it('rejects missing oracles, subjective cleanup, forbidden commands/paths, bad budgets, and rag_query ABSTAIN', async () => {
      const noOracle = await evaluateAdmission({
        goal: 'Fix bug in src/math.ts',
        allowedGlobs: ['src/math.ts'],
      });
      expect(noOracle.admitted).toBe(false);
      expect(noOracle.reasonCode).toBe('MISSING_ORACLE');

      const subjective = await evaluateAdmission({
        goal: 'Clean up and polish code across auth module',
        oracle: { sgScan: true },
        allowedGlobs: ['src/middleware/*.ts'],
      });
      expect(subjective.admitted).toBe(false);
      expect(subjective.reasonCode).toBe('HUMAN_REQUIRED');

      const forbiddenCmd = await evaluateAdmission({
        goal: 'Fix tests and run git push origin main',
        oracle: { tsc: true },
        allowedGlobs: ['src/a.ts'],
      });
      expect(forbiddenCmd.admitted).toBe(false);
      expect(forbiddenCmd.reasonCode).toBe('FORBIDDEN_ACTION');

      const forbiddenEnv = await evaluateAdmission({
        goal: 'Update runtime config values',
        oracle: { tsc: true },
        allowedGlobs: ['.env.local'],
      });
      expect(forbiddenEnv.admitted).toBe(false);
      expect(forbiddenEnv.reasonCode).toBe('FORBIDDEN_ACTION');

      const forbiddenCi = await evaluateAdmission({
        goal: 'Adjust verification workflow',
        oracle: { tsc: true },
        allowedGlobs: ['.github/workflows/verify.yml'],
      });
      expect(forbiddenCi.admitted).toBe(false);
      expect(forbiddenCi.reasonCode).toBe('FORBIDDEN_ACTION');

      const badCap = await evaluateAdmission({
        goal: 'Fix failing test in src/math.ts',
        oracle: { testCommand: 'npx vitest run' },
        allowedGlobs: ['src/math.ts'],
        maxIterations: 9,
      });
      expect(badCap.admitted).toBe(false);
      expect(badCap.reasonCode).toBe('INVALID_BUDGET');

      const defaultBudgets = await evaluateAdmission({
        goal: 'Verify default reasoning tokenBudget and deadlineMs',
        oracle: { tsc: true },
        allowedGlobs: ['src/math.ts'],
      });
      expect(defaultBudgets.admitted).toBe(true);
      expect(defaultBudgets.contract?.tokenBudget).toBe(80_000);
      expect(defaultBudgets.contract?.deadlineMs).toBe(600_000);

      const maxAligned = await evaluateAdmission({
        goal: 'Verify max aligned tokenBudget and deadlineMs caps',
        oracle: { tsc: true },
        allowedGlobs: ['src/math.ts'],
        tokenBudget: 500_000,
        deadlineMs: 3_600_000,
      });
      expect(maxAligned.admitted).toBe(true);
      expect(maxAligned.contract?.tokenBudget).toBe(500_000);
      expect(maxAligned.contract?.deadlineMs).toBe(3_600_000);

      const abortedByGrounding = await evaluateAdmission(
        {
          goal: 'Fix src/services/nonexistent-vault.ts',
          oracle: { tsc: true },
          allowedGlobs: ['src/services/*.ts'],
        },
        {
          groundingEvaluator: async () => ({
            decision: 'ABSTAIN',
            missingEntities: ['src/services/nonexistent-vault.ts'],
          }),
        }
      );
      expect(abortedByGrounding.admitted).toBe(false);
      expect(abortedByGrounding.reasonCode).toBe('ABSTAIN_GROUNDING_FAILED');
      expect(abortedByGrounding.missingEntities).toContain('src/services/nonexistent-vault.ts');

      const valid = await evaluateAdmission(
        {
          goal: 'Fix add return bug in src/math.ts',
          profile: 'code-fix',
          oracle: { tsc: true, testCommand: 'npx vitest run tests/math.test.ts' },
          allowedGlobs: ['src/*.ts'],
        },
        {
          groundingEvaluator: async () => ({ decision: 'HIT' }),
        }
      );
      expect(valid.admitted).toBe(true);
      expect(valid.contract?.maxIterations).toBe(5);
    });
  });

  describe('4. WorktreeSandbox Ephemeral Index Snapshots, Rollback, & Symlink Escape Blocking', () => {
    it('captures tracked+untracked via GIT_INDEX_FILE without dirtying staging, enforces scope/churn, blocks symlinks, and rolls back', async () => {
      const repoDir = await initTempGitRepo();
      cleanupDirs.push(repoDir);

      const sandbox = await WorktreeSandbox.createSandbox(repoDir, 'p1-wt-1');
      try {
        expect(fs.existsSync(sandbox.worktreePath)).toBe(true);

        // Mutate tracked file + add untracked file inside worktree
        fs.writeFileSync(path.join(sandbox.worktreePath, 'src', 'math.ts'), 'export const add = (a: number, b: number) => a + b;\n');
        fs.writeFileSync(path.join(sandbox.worktreePath, 'src', 'helper.ts'), 'export const helper = 1;\n');

        const snap1 = await WorktreeSandbox.captureSnapshot(sandbox.worktreePath);
        expect(snap1).not.toBe(sandbox.baseTreeSha);

        // Real staging index inside worktree must remain empty (no staged entries from snapshot!)
        const { stdout: stagedAfterSnap } = await execFileAsync('git', ['diff', '--cached', '--name-only'], {
          cwd: sandbox.worktreePath,
        });
        expect(stagedAfterSnap.trim()).toBe('');

        // Within allowedGlobs & caps
        const okDiff = await WorktreeSandbox.inspectDiffAgainstBase(sandbox, snap1, ['src/*.ts'], 5, 50);
        expect(okDiff.withinCaps).toBe(true);
        expect(okDiff.filesChanged).toBe(2);
        expect(okDiff.changedLines).toBeGreaterThanOrEqual(3);
        expect(okDiff.touchedPaths).toEqual(['src/helper.ts', 'src/math.ts']);

        // Out-of-scope glob check fails closed
        const outScope = await WorktreeSandbox.inspectDiffAgainstBase(sandbox, snap1, ['src/math.ts'], 5, 50);
        expect(outScope.withinCaps).toBe(false);
        expect(outScope.outOfScopePaths).toEqual(['src/helper.ts']);
        expect(outScope.violationReason).toContain('SCOPE_VIOLATION');

        // Churn cap check fails closed
        const tooManyFiles = await WorktreeSandbox.inspectDiffAgainstBase(sandbox, snap1, ['src/*.ts'], 1, 50);
        expect(tooManyFiles.withinCaps).toBe(false);
        expect(tooManyFiles.violationReason).toContain('CHURN_FILES_EXCEEDED');

        // Symlink escape detection fails closed
        const outsideTarget = path.join(os.tmpdir(), 'outside-secret.txt');
        fs.symlinkSync(outsideTarget, path.join(sandbox.worktreePath, 'src', 'escape-link.ts'));
        const snapSymlink = await WorktreeSandbox.captureSnapshot(sandbox.worktreePath);
        const symDiff = await WorktreeSandbox.inspectDiffAgainstBase(sandbox, snapSymlink, ['src/**'], 10, 200);
        expect(symDiff.withinCaps).toBe(false);
        expect(symDiff.newSymlinks).toContain('src/escape-link.ts');
        expect(symDiff.escapedPaths).toContain('src/escape-link.ts');
        expect(symDiff.violationReason).toContain('SYMLINK_BLOCKED');

        // Deterministic rollback to baseTreeSha restores tracked edits and cleans untracked/symlink files
        await WorktreeSandbox.rollbackToTree(sandbox.worktreePath, sandbox.baseTreeSha);
        const { stdout: statusAfterRollback } = await execFileAsync('git', ['status', '--porcelain'], {
          cwd: sandbox.worktreePath,
        });
        expect(statusAfterRollback.trim()).toBe('');
        expect(fs.existsSync(path.join(sandbox.worktreePath, 'src', 'helper.ts'))).toBe(false);
        expect(fs.existsSync(path.join(sandbox.worktreePath, 'src', 'escape-link.ts'))).toBe(false);

        // Main repo tree remained completely untouched throughout
        const { stdout: mainStatus } = await execFileAsync('git', ['status', '--porcelain'], { cwd: repoDir });
        expect(mainStatus.trim()).toBe('');
      } finally {
        await WorktreeSandbox.cleanupSandbox(sandbox);
      }
    });
  });

  describe('5. Startup Crash Recovery & Orphan Reconciliation', () => {
    it('rolls back & aborts orphaned MUTATE runs, releases file locks, cleans worktrees, and emits DLQ handoff', async () => {
      const repoDir = await initTempGitRepo();
      cleanupDirs.push(repoDir);

      const dbPath = path.join(os.tmpdir(), `ase-crash-orch-${Date.now()}.db`);
      const dlqPath = path.join(os.tmpdir(), `ase-crash-dlq-${Date.now()}.db`);
      cleanupDirs.push(dbPath, dlqPath);

      const orch = new OrchestrationDB(dbPath);
      const dlq = new DeadLetterQueue(dlqPath);
      const store = new LoopStore(orch.getDB());

      try {
        const runId = 'crash-mutate-1';
        store.createRun({
          runId,
          contract: {
            goal: 'Fix bug in src/math.ts',
            profile: 'code-fix',
            repoPath: repoDir,
            oracle: { tsc: true },
            allowedGlobs: ['src/math.ts'],
            maxFiles: 5,
            maxChangedLines: 100,
            maxIterations: 5,
            deadlineMs: 120_000,
            tokenBudget: 10_000,
            webCallsCap: 1,
          },
        });

        const sandbox = await WorktreeSandbox.createSandbox(repoDir, runId);
        store.transitionState({
          runId,
          toState: 'ISOLATE_WORKTREE',
          worktreePath: sandbox.worktreePath,
          branchName: sandbox.branchName,
          baseSha: sandbox.baseSha,
          bestTreeSha: sandbox.baseTreeSha,
        });
        store.transitionState({ runId, toState: 'GROUND_CONTEXT' });
        store.transitionState({ runId, toState: 'PLAN', iteration: 1 });
        store.transitionState({ runId, toState: 'MUTATE', iteration: 1 });

        // Simulate dirty partial edit + untracked file + held file lock prior to server crash
        fs.writeFileSync(path.join(sandbox.worktreePath, 'src', 'math.ts'), 'BROKEN_HALF_WRITE');
        fs.writeFileSync(path.join(sandbox.worktreePath, 'src', 'untracked_junk.ts'), 'junk');
        await orch.acquireFileLock(path.join(sandbox.worktreePath, 'src', 'math.ts'), 'loop-agent', runId, 'exclusive', 30);

        const actions = await reconcileOrphanedLoops({ store, orchestrationDb: orch, dlq });
        expect(actions).toHaveLength(1);
        expect(actions[0].action).toBe('rolled_back_aborted');
        expect(actions[0].worktreeCleaned).toBe(true);
        expect(actions[0].locksReleased).toBe(1);
        expect(actions[0].dlqId).toBeTypeOf('number');

        const recoveredRun = store.getRun(runId);
        expect(recoveredRun?.status).toBe('aborted');
        expect(recoveredRun?.state).toBe('ABORT_ROLLBACK');

        // Zero orphaned worktrees left behind
        const worktrees = await WorktreeManager.listWorktrees(repoDir);
        expect(worktrees.filter((w) => !w.isMain)).toHaveLength(0);
        expect(fs.existsSync(sandbox.worktreePath)).toBe(false);
        expect(dlq.list()).toHaveLength(1);
      } finally {
        dlq.close();
        orch.close();
      }
    });

    it('cleanly resumes orphaned PLAN run after resetting dirty working tree back to last verified tree SHA', async () => {
      const repoDir = await initTempGitRepo();
      cleanupDirs.push(repoDir);

      const dbPath = path.join(os.tmpdir(), `ase-resume-orch-${Date.now()}.db`);
      cleanupDirs.push(dbPath);
      const orch = new OrchestrationDB(dbPath);
      const store = new LoopStore(orch.getDB());

      let worktreePathToClean: string | null = null;
      try {
        const runId = 'crash-plan-resume-1';
        store.createRun({
          runId,
          contract: {
            goal: 'Refactor src/math.ts cleanly',
            profile: 'refactor',
            repoPath: repoDir,
            oracle: { tsc: true },
            allowedGlobs: ['src/math.ts'],
            maxFiles: 5,
            maxChangedLines: 100,
            maxIterations: 5,
            deadlineMs: 120_000,
            tokenBudget: 10_000,
            webCallsCap: 1,
          },
        });

        const sandbox = await WorktreeSandbox.createSandbox(repoDir, runId);
        worktreePathToClean = sandbox.worktreePath;
        store.transitionState({
          runId,
          toState: 'ISOLATE_WORKTREE',
          worktreePath: sandbox.worktreePath,
          branchName: sandbox.branchName,
          baseSha: sandbox.baseSha,
          bestTreeSha: sandbox.baseTreeSha,
        });
        store.transitionState({ runId, toState: 'GROUND_CONTEXT' });
        store.transitionState({ runId, toState: 'PLAN', iteration: 1 });

        // Dirty stray file left behind on disk before crash
        fs.writeFileSync(path.join(sandbox.worktreePath, 'src', 'stray.ts'), 'stray');

        const actions = await reconcileOrphanedLoops({ store, orchestrationDb: orch });
        expect(actions).toHaveLength(1);
        expect(actions[0].action).toBe('resumed');
        expect(store.getRun(runId)?.status).toBe('running');
        expect(store.getRun(runId)?.state).toBe('PLAN');
        expect(fs.existsSync(path.join(sandbox.worktreePath, 'src', 'stray.ts'))).toBe(false);
      } finally {
        if (worktreePathToClean) {
          await WorktreeSandbox.cleanupSandbox({ repoPath: repoDir, worktreePath: worktreePathToClean });
        }
        orch.close();
      }
    });
  });
});
