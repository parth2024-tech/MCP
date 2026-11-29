import { execFile } from 'child_process';
import fs from 'fs';
import os from 'os';
import path from 'path';
import { promisify } from 'util';
import { afterEach, describe, expect, it } from 'vitest';
import { Container } from '../src/core/Container';
import { DeadLetterQueue } from '../src/services/dead-letter-queue';
import { LoopEngine } from '../src/services/loop/loop-engine';
import { LoopStore } from '../src/services/loop/loop-store';
import { auditDiffWithAst } from '../src/services/loop/diff-auditor';
import { WorktreeSandbox } from '../src/services/loop/worktree-sandbox';
import GetLoopStateTool from '../src/tools/get_loop_state';
import RunGoalLoopTool from '../src/tools/run_goal_loop';

const BetterSqlite3 = require('better-sqlite3');
const execFileAsync = promisify(execFile);

describe('Canonical FSM Goal Loop Tools & Engine (Migrated from GoalLoopEngine)', () => {
  const cleanupDirs: string[] = [];

  afterEach(() => {
    while (cleanupDirs.length > 0) {
      const dir = cleanupDirs.pop()!;
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  function makeTmpDir(prefix: string): string {
    const d = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
    cleanupDirs.push(d);
    return d;
  }

  async function initRepoWithBug(): Promise<string> {
    const repoDir = makeTmpDir('ase-mig-repo-');
    await execFileAsync('git', ['init', '-b', 'main'], { cwd: repoDir });
    await execFileAsync('git', ['config', 'user.email', 'test@ase.local'], { cwd: repoDir });
    await execFileAsync('git', ['config', 'user.name', 'ASE Test'], { cwd: repoDir });

    fs.mkdirSync(path.join(repoDir, 'src'), { recursive: true });
    fs.mkdirSync(path.join(repoDir, 'tests'), { recursive: true });
    fs.writeFileSync(
      path.join(repoDir, 'tsconfig.json'),
      JSON.stringify({ compilerOptions: { target: 'ES2022', module: 'CommonJS', strict: true, noEmit: true } }),
      'utf8'
    );
    fs.writeFileSync(
      path.join(repoDir, 'src', 'sum.ts'),
      'export function sum(a: number, b: number): number { return a - b; }\n',
      'utf8'
    );
    fs.writeFileSync(
      path.join(repoDir, 'tests', 'sum.test.mjs'),
      [
        "import fs from 'node:fs';",
        "import path from 'node:path';",
        "const txt = fs.readFileSync(path.join(process.cwd(), 'src', 'sum.ts'), 'utf8');",
        "if (txt.includes('return a - b')) { console.error('Tests 1 failed'); process.exit(1); }",
        "console.log('Tests 1 passed');",
      ].join('\n'),
      'utf8'
    );
    await execFileAsync('git', ['add', '-A'], { cwd: repoDir });
    await execFileAsync('git', ['commit', '-m', 'chore: buggy baseline'], { cwd: repoDir });
    return repoDir;
  }

  function makeToolContainer(db: unknown, dlq: DeadLetterQueue): { container: Container; store: LoopStore } {
    const container = new Container();
    const store = new LoopStore(db as ConstructorParameters<typeof LoopStore>[0]);
    container.register('OrchestrationDB', { getDB: () => db });
    container.register('LoopStore', store);
    container.register('DeadLetterQueue', dlq);
    return { container, store };
  }

  it('rejects max_iterations > 8 in discriminated union schema and converts inputSchema cleanly', () => {
    const tool = new RunGoalLoopTool();
    expect(tool.inputSchema).toBeDefined();
    expect(() =>
      tool.schema.parse({
        action: 'start',
        goal: 'Fix sum function in src/sum.ts',
        oracle: { tsc: true },
        allowed_globs: ['src/**'],
        max_iterations: 9,
      })
    ).toThrow();
  });

  it('drives step-based start -> mutate in worktree -> step -> CONVERGED preserving branch, patch, and SQLite state', async () => {
    const repoDir = await initRepoWithBug();
    const db = new BetterSqlite3(':memory:');
    const dlq = new DeadLetterQueue(':memory:');
    const { container } = makeToolContainer(db, dlq);
    const runTool = new RunGoalLoopTool();
    const stateTool = new GetLoopStateTool();

    try {
      const startRes = (await runTool.validateAndExecute(
        {
          action: 'start',
          goal: 'Fix sum(a, b) subtraction bug in src/sum.ts',
          repo_path: repoDir,
          oracle: { tsc: true, test_command: 'node tests/sum.test.mjs' },
          allowed_globs: ['src/**'],
          max_iterations: 4,
        },
        { container, reqId: 'req-start' }
      )) as Record<string, unknown>;

      expect(startRes.admitted).toBe(true);
      expect(startRes.state).toBe('PLAN');
      const runId = String(startRes.run_id);
      const wtPath = String(startRes.worktree_path);
      expect(fs.existsSync(wtPath)).toBe(true);

      // Mutate strictly inside isolated worktree
      fs.writeFileSync(
        path.join(wtPath, 'src', 'sum.ts'),
        'export function sum(a: number, b: number): number { return a + b; }\n',
        'utf8'
      );

      const stepRes = (await runTool.validateAndExecute(
        {
          action: 'step',
          run_id: runId,
          hypothesis: 'Replace subtraction with addition',
          tokens_used: 450,
          self_claimed_done: true,
        },
        { container, reqId: 'req-step' }
      )) as Record<string, unknown>;

      expect(stepRes.converged).toBe(true);
      expect(stepRes.state).toBe('CONVERGED');
      expect(stepRes.status).toBe('converged');
      expect(stepRes.layer_a_passed).toBe(true);
      expect(stepRes.layer_b_passed).toBe(true);
      expect(String(stepRes.unified_patch)).toContain('+export function sum(a: number, b: number): number { return a + b; }');

      // Verified worktree & branch are preserved on CONVERGED while main stays untouched
      expect(fs.existsSync(wtPath)).toBe(true);
      expect(fs.readFileSync(path.join(repoDir, 'src', 'sum.ts'), 'utf8')).toContain('return a - b');

      // GetLoopState reads canonical SQLite state cleanly without Redis
      const queried = (await stateTool.validateAndExecute(
        { run_id: runId },
        { container, reqId: 'req-state' }
      )) as {
        found: boolean;
        run: { state: string; status: string; dlq_id: number | null };
        checkpoints: Array<{ to_state: string }>;
      };
      expect(queried.found).toBe(true);
      expect(queried.run.state).toBe('CONVERGED');
      expect(queried.run.status).toBe('converged');
      expect(queried.checkpoints.map((c) => c.to_state)).toContain('REVIEW_INDEPENDENT');

      // Cleanup preserved worktree on test teardown
      await WorktreeSandbox.cleanupSandbox({ repoPath: repoDir, worktreePath: wtPath });
    } finally {
      db.close();
      dlq.close();
    }
  }, 15_000);

  it('reaps worktree and writes DLQ hand-off on explicit abort and rejects broken syntax via Babel AST', async () => {
    const repoDir = await initRepoWithBug();
    const db = new BetterSqlite3(':memory:');
    const dlq = new DeadLetterQueue(':memory:');
    const { container } = makeToolContainer(db, dlq);
    const runTool = new RunGoalLoopTool();
    const stateTool = new GetLoopStateTool();

    try {
      const startRes = (await runTool.validateAndExecute(
        {
          action: 'start',
          goal: 'Fix sum(a, b) with AST syntax protection',
          repo_path: repoDir,
          oracle: { tsc: true, test_command: 'node tests/sum.test.mjs' },
          allowed_globs: ['src/**'],
        },
        { container, reqId: 'req-start-2' }
      )) as Record<string, unknown>;
      const runId = String(startRes.run_id);
      const wtPath = String(startRes.worktree_path);

      // Verify broken TS syntax is caught by Babel AST diff auditor directly
      fs.writeFileSync(path.join(wtPath, 'src', 'sum.ts'), 'export function broken( { const x = ;;; }\n', 'utf8');
      const snap = await WorktreeSandbox.captureSnapshot(wtPath);
      const audit = await auditDiffWithAst({
        worktreePath: wtPath,
        baseTreeSha: String(startRes.best_tree_sha),
        snapshotTreeSha: snap,
        profile: 'code-fix',
        allowedGlobs: ['src/**'],
        maxFiles: 5,
        maxChangedLines: 50,
      });
      expect(audit.passed).toBe(false);
      expect(audit.violations[0].code).toBe('AST_PARSE_ERROR');

      // Explicit abort rolls back, writes DLQ handoff, and reaps worktree
      const abortRes = (await runTool.validateAndExecute(
        { action: 'abort', run_id: runId, reason: 'Operator cancelled after syntax failure' },
        { container, reqId: 'req-abort' }
      )) as Record<string, unknown>;

      expect(abortRes.state).toBe('ABORT_ROLLBACK');
      expect(abortRes.worktree_cleaned).toBe(true);
      expect(abortRes.dlq_id).not.toBeNull();
      expect(fs.existsSync(wtPath)).toBe(false);

      const stateRes = (await stateTool.validateAndExecute(
        { run_id: runId },
        { container, reqId: 'req-state-2' }
      )) as { dlq_id: number | null; dlq_handoff: { error_code: string } | null };
      expect(stateRes.dlq_id).toBe(abortRes.dlq_id);
      expect(stateRes.dlq_handoff?.error_code).toBe('MANUAL_ABORT');

      // Also verify headless LoopEngine stagnation halt in <= 2 repeat cycles
      const store = new LoopStore(db);
      const engine = new LoopEngine({ store, dlq });
      const oscRes = await engine.run({
        runId: 'engine-osc-migrated',
        contract: {
          goal: 'Fix sum(a, b) with stubborn non-fixing mutator',
          repoPath: repoDir,
          oracle: { tsc: true, testCommand: 'node tests/sum.test.mjs' },
          allowedGlobs: ['src/**'],
          maxIterations: 6,
        },
        mutator: {
          async mutate(ctx) {
            fs.writeFileSync(
              path.join(ctx.worktreePath, 'src', 'sum.ts'),
              `export function sum(a: number, b: number): number { return a - b; }\n`,
              'utf8'
            );
            return { hypothesis: 'No-op keeping failure' };
          },
        },
      });
      expect(oscRes.converged).toBe(false);
      expect(oscRes.reasonCode).toBe('OSCILLATION_ABORT');
      expect(oscRes.iterationsExecuted).toBeLessThanOrEqual(2);
    } finally {
      db.close();
      dlq.close();
    }
  }, 15_000);
});
