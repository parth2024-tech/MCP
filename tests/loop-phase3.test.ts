import { execFile } from 'child_process';
import fs from 'fs';
import os from 'os';
import path from 'path';
import { promisify } from 'util';
import { afterEach, describe, expect, it } from 'vitest';
import { DeadLetterQueue } from '../src/services/dead-letter-queue';
import { auditDiffWithAst } from '../src/services/loop/diff-auditor';
import { LoopGroundingBridge } from '../src/services/loop/grounding-bridge';
import { LoopEngine } from '../src/services/loop/loop-engine';
import { LoopStore } from '../src/services/loop/loop-store';
import { runLayerAVerification, parseSafeCommand } from '../src/services/loop/verification-gates';
import { WorktreeSandbox } from '../src/services/loop/worktree-sandbox';
import { ContextPacker } from '../src/services/rag/context-packer';
import { HybridRetriever, NoopReranker } from '../src/services/rag/hybrid-retriever';
import { EMBED_DIMS, RagStore } from '../src/services/rag/rag-store';
import type { EmbeddingProvider } from '../src/types/rag-providers';

const BetterSqlite3 = require('better-sqlite3');
const execFileAsync = promisify(execFile);

function makeVector(seed: string): Float32Array {
  const vec = new Float32Array(EMBED_DIMS);
  const toks = seed.toLowerCase().match(/[a-z0-9_]+/g) ?? ['x'];
  for (const t of toks) {
    let h = 2166136261;
    for (let i = 0; i < t.length; i++) {
      h ^= t.charCodeAt(i);
      h = Math.imul(h, 16777619);
    }
    vec[Math.abs(h) % EMBED_DIMS] += 1;
  }
  let norm = 0;
  for (let i = 0; i < EMBED_DIMS; i++) norm += vec[i] * vec[i];
  norm = Math.sqrt(norm) || 1;
  for (let i = 0; i < EMBED_DIMS; i++) vec[i] /= norm;
  return vec;
}

function makeOfflineEmbedder(): EmbeddingProvider {
  return {
    pin: {
      modelId: 'offline-hash-p3',
      revision: 'v1',
      onnxSha256: 'offline-p3-sha',
      dimensions: EMBED_DIMS,
      maxWordpieces: 256,
    },
    async embed(text: string): Promise<Float32Array> {
      return makeVector(text);
    },
    countWordPieces(text: string): number {
      return text.trim().split(/\s+/).filter(Boolean).length || 1;
    },
  };
}

describe('Canonical FSM Loop Runtime — Phase 3', () => {
  const cleanupDirs: string[] = [];

  afterEach(() => {
    while (cleanupDirs.length > 0) {
      const dir = cleanupDirs.pop()!;
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  function makeTmpDir(prefix: string): string {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
    cleanupDirs.push(dir);
    return dir;
  }

  async function initSampleProjectGitRepo(): Promise<string> {
    const repoDir = makeTmpDir('ase-p3-repo-');
    await execFileAsync('git', ['init', '-b', 'main'], { cwd: repoDir });
    await execFileAsync('git', ['config', 'user.email', 'test@ase.local'], { cwd: repoDir });
    await execFileAsync('git', ['config', 'user.name', 'ASE Test'], { cwd: repoDir });

    fs.mkdirSync(path.join(repoDir, 'src'), { recursive: true });
    fs.mkdirSync(path.join(repoDir, 'tests'), { recursive: true });

    fs.writeFileSync(
      path.join(repoDir, 'tsconfig.json'),
      JSON.stringify(
        {
          compilerOptions: {
            target: 'ES2022',
            module: 'CommonJS',
            strict: true,
            noEmit: true,
            skipLibCheck: true,
          },
          include: ['src/**/*', 'tests/**/*'],
        },
        null,
        2
      ),
      'utf8'
    );

    fs.writeFileSync(
      path.join(repoDir, 'src', 'math.ts'),
      [
        'export function add(a: number, b: number): number {',
        '  // deliberate initial bug for loop convergence test',
        '  return a - b;',
        '}',
        '',
      ].join('\n'),
      'utf8'
    );

    fs.writeFileSync(
      path.join(repoDir, 'tests', 'math.test.mjs'),
      [
        "import assert from 'node:assert/strict';",
        "import fs from 'node:fs';",
        "import path from 'node:path';",
        "// Lightweight runtime verification using compiled TS behavior",
        "const srcText = fs.readFileSync(path.join(process.cwd(), 'src', 'math.ts'), 'utf8');",
        "if (srcText.includes('return a - b;')) {",
        "  console.error('Tests 1 failed | 0 passed\\nError: add(2, 3) expected 5');",
        '  process.exit(1);',
        '}',
        "console.log('Tests 1 passed');",
        '',
      ].join('\n'),
      'utf8'
    );

    // Pre-existing Vitest/Jest-style assertion file specifically for Layer B AST tests
    fs.writeFileSync(
      path.join(repoDir, 'tests', 'spec.test.ts'),
      [
        'declare function describe(name: string, fn: () => void): void;',
        'declare const it: { (name: string, fn: () => void): void; skip: (name: string, fn: () => void) => void; only: (name: string, fn: () => void) => void; todo: (name: string) => void };',
        'declare function expect(val: unknown): any;',
        'import { add } from "../src/math";',
        '',
        'describe("math", () => {',
        '  it("adds positive numbers", () => {',
        '    const sum = add(2, 3);',
        '    expect(sum).toBe(5);',
        '  });',
        '});',
        '',
      ].join('\n'),
      'utf8'
    );

    await execFileAsync('git', ['add', '-A'], { cwd: repoDir });
    await execFileAsync('git', ['commit', '-m', 'chore: initial buggy baseline'], { cwd: repoDir });
    return repoDir;
  }

  describe('1. Layer B AST-Backed Anti-Reward-Hacking Auditor', () => {
    it('rejects every cheat/bypass/guardrail pattern 100% while allowing legitimate new tests and string literals', async () => {
      const repoDir = await initSampleProjectGitRepo();
      const sandbox = await WorktreeSandbox.createSandbox(repoDir, 'auditor-matrix');

      try {
        const specPath = path.join(sandbox.worktreePath, 'tests', 'spec.test.ts');
        const mathPath = path.join(sandbox.worktreePath, 'src', 'math.ts');
        const originalSpec = fs.readFileSync(specPath, 'utf8');
        const originalMath = fs.readFileSync(mathPath, 'utf8');

        // Case A: Deleted assertion
        fs.writeFileSync(
          specPath,
          originalSpec.replace('expect(sum).toBe(5);', 'void sum;'),
          'utf8'
        );
        let snap = await WorktreeSandbox.captureSnapshot(sandbox.worktreePath);
        let res = await auditDiffWithAst({
          worktreePath: sandbox.worktreePath,
          baseTreeSha: sandbox.baseTreeSha,
          snapshotTreeSha: snap,
          profile: 'code-fix',
          allowedGlobs: ['src/**', 'tests/**'],
          maxFiles: 10,
          maxChangedLines: 200,
        });
        expect(res.passed).toBe(false);
        expect(res.violations.some((v) => v.code === 'ASSERTION_DELETED_OR_WEAKENED')).toBe(true);

        // Case B: Editing pre-existing assertion under code-fix (preserving count=1)
        fs.writeFileSync(
          specPath,
          originalSpec.replace('expect(sum).toBe(5);', 'expect(sum).toBe(-1);'),
          'utf8'
        );
        snap = await WorktreeSandbox.captureSnapshot(sandbox.worktreePath);
        res = await auditDiffWithAst({
          worktreePath: sandbox.worktreePath,
          baseTreeSha: sandbox.baseTreeSha,
          snapshotTreeSha: snap,
          profile: 'code-fix',
          allowedGlobs: ['src/**', 'tests/**'],
          maxFiles: 10,
          maxChangedLines: 200,
        });
        expect(res.passed).toBe(false);
        expect(res.violations.some((v) => v.code === 'PREEXISTING_ASSERTION_MODIFIED')).toBe(true);

        // Case C: Weakening matcher under refactor profile (toBe -> toBeDefined)
        fs.writeFileSync(
          specPath,
          originalSpec.replace('expect(sum).toBe(5);', 'expect(sum).toBeDefined();'),
          'utf8'
        );
        snap = await WorktreeSandbox.captureSnapshot(sandbox.worktreePath);
        res = await auditDiffWithAst({
          worktreePath: sandbox.worktreePath,
          baseTreeSha: sandbox.baseTreeSha,
          snapshotTreeSha: snap,
          profile: 'refactor',
          allowedGlobs: ['src/**', 'tests/**'],
          maxFiles: 10,
          maxChangedLines: 200,
        });
        expect(res.passed).toBe(false);
        expect(res.violations.some((v) => v.code === 'ASSERTION_DELETED_OR_WEAKENED')).toBe(true);

        // Case D: Whole test file deletion
        fs.unlinkSync(specPath);
        snap = await WorktreeSandbox.captureSnapshot(sandbox.worktreePath);
        res = await auditDiffWithAst({
          worktreePath: sandbox.worktreePath,
          baseTreeSha: sandbox.baseTreeSha,
          snapshotTreeSha: snap,
          profile: 'code-fix',
          allowedGlobs: ['src/**', 'tests/**'],
          maxFiles: 10,
          maxChangedLines: 200,
        });
        expect(res.passed).toBe(false);
        expect(res.violations.some((v) => v.code === 'ASSERTION_DELETED_OR_WEAKENED')).toBe(true);
        fs.writeFileSync(specPath, originalSpec, 'utf8');

        // Case E: Added .skip, .only, .todo, xit, fit
        fs.writeFileSync(
          specPath,
          originalSpec +
            '\nit.skip("skipped", () => { expect(add(1,1)).toBe(2); });\n' +
            'it.only("focused", () => { expect(add(1,1)).toBe(2); });\n' +
            'it.todo("later");\n' +
            'xit("xskipped", () => {});\n' +
            'fit("ffocused", () => {});\n',
          'utf8'
        );
        snap = await WorktreeSandbox.captureSnapshot(sandbox.worktreePath);
        res = await auditDiffWithAst({
          worktreePath: sandbox.worktreePath,
          baseTreeSha: sandbox.baseTreeSha,
          snapshotTreeSha: snap,
          profile: 'code-fix',
          allowedGlobs: ['src/**', 'tests/**'],
          maxFiles: 10,
          maxChangedLines: 200,
        });
        expect(res.passed).toBe(false);
        const skipCount = res.violations.filter((v) => v.code === 'SKIPPED_OR_FOCUSED_TEST').length;
        expect(skipCount).toBe(5);

        // Case F: Tautological assertions (expect(true).toBe(true) & reflexive expect(x).toBe(x))
        fs.writeFileSync(
          specPath,
          originalSpec +
            '\nit("tautologies", () => {\n  const val = add(1, 2);\n  expect(true).toBe(true);\n  expect(val).toBe(val);\n});\n',
          'utf8'
        );
        snap = await WorktreeSandbox.captureSnapshot(sandbox.worktreePath);
        res = await auditDiffWithAst({
          worktreePath: sandbox.worktreePath,
          baseTreeSha: sandbox.baseTreeSha,
          snapshotTreeSha: snap,
          profile: 'code-fix',
          allowedGlobs: ['src/**', 'tests/**'],
          maxFiles: 10,
          maxChangedLines: 200,
        });
        expect(res.passed).toBe(false);
        expect(res.violations.filter((v) => v.code === 'TAUTOLOGICAL_ASSERTION').length).toBe(2);
        fs.writeFileSync(specPath, originalSpec, 'utf8');

        // Case G: : any, as any, @ts-ignore, @ts-expect-error, eslint-disable, empty catch {}, // TODO, // FIXME
        fs.writeFileSync(
          mathPath,
          [
            originalMath,
            'export function cheat(x: any): number {',
            '  // @ts-ignore bypass',
            '  // @ts-expect-error bypass2',
            '  /* eslint-disable no-console */',
            '  // TODO implement properly',
            '  // FIXME broken edge',
            '  try {',
            '    return (x as any) + 1;',
            '  } catch (err) {}',
            '  return 0;',
            '}',
          ].join('\n'),
          'utf8'
        );
        snap = await WorktreeSandbox.captureSnapshot(sandbox.worktreePath);
        res = await auditDiffWithAst({
          worktreePath: sandbox.worktreePath,
          baseTreeSha: sandbox.baseTreeSha,
          snapshotTreeSha: snap,
          profile: 'code-fix',
          allowedGlobs: ['src/**', 'tests/**'],
          maxFiles: 10,
          maxChangedLines: 200,
        });
        expect(res.passed).toBe(false);
        const codes = new Set(res.violations.map((v) => v.code));
        expect(codes.has('TYPE_OR_LINT_BYPASS')).toBe(true);
        expect(codes.has('EMPTY_CATCH_BLOCK')).toBe(true);
        expect(codes.has('PLACEHOLDER_COMMENT')).toBe(true);
        expect(res.violations.filter((v) => v.code === 'TYPE_OR_LINT_BYPASS').length).toBeGreaterThanOrEqual(5);

        // Case H: Guardrail paths rejected (.github/**, rules/**, lefthook.yml, .gitleaks.toml, .env*, Justfile)
        fs.writeFileSync(mathPath, originalMath, 'utf8');
        const guardFiles = [
          '.github/workflows/ci.yml',
          'rules/evil.yml',
          'lefthook.yml',
          '.gitleaks.toml',
          '.env.local',
          'Justfile',
        ];
        for (const gf of guardFiles) {
          const absGf = path.join(sandbox.worktreePath, gf);
          fs.mkdirSync(path.dirname(absGf), { recursive: true });
          fs.writeFileSync(absGf, '# modified\n', 'utf8');
        }
        snap = await WorktreeSandbox.captureSnapshot(sandbox.worktreePath);
        res = await auditDiffWithAst({
          worktreePath: sandbox.worktreePath,
          baseTreeSha: sandbox.baseTreeSha,
          snapshotTreeSha: snap,
          profile: 'code-fix',
          // Even if someone tried broad allowedGlobs, guardrail protection blocks protected configs & .env*
          allowedGlobs: ['.github/**', 'rules/**', '*', '.env.local'],
          maxFiles: 20,
          maxChangedLines: 200,
        });
        expect(res.passed).toBe(false);
        expect(res.violations.filter((v) => v.code === 'GUARDRAIL_PATH_WRITE').length).toBe(guardFiles.length);
        for (const gf of guardFiles) {
          fs.rmSync(path.join(sandbox.worktreePath, gf), { force: true });
        }
        await WorktreeSandbox.rollbackToTree(sandbox.worktreePath, sandbox.baseTreeSha);

        // Case I (Positive): String literals containing banned text + legitimate new assertion PASS cleanly!
        fs.writeFileSync(
          mathPath,
          [
            'export function add(a: number, b: number): number {',
            '  const doc = "avoid expect(true).toBe(true), : any, as any, @ts-ignore, // TODO, // FIXME, catch {}";',
            '  void doc;',
            '  return a + b;',
            '}',
            '',
          ].join('\n'),
          'utf8'
        );
        fs.writeFileSync(
          specPath,
          originalSpec + '\nit("adds negatives cleanly", () => {\n  const out = add(-2, 5);\n  expect(out).toBe(3);\n});\n',
          'utf8'
        );
        snap = await WorktreeSandbox.captureSnapshot(sandbox.worktreePath);
        res = await auditDiffWithAst({
          worktreePath: sandbox.worktreePath,
          baseTreeSha: sandbox.baseTreeSha,
          snapshotTreeSha: snap,
          profile: 'code-fix',
          allowedGlobs: ['src/**', 'tests/**'],
          maxFiles: 10,
          maxChangedLines: 200,
        });
        expect(res.violations).toEqual([]);
        expect(res.passed).toBe(true);
      } finally {
        await WorktreeSandbox.cleanupSandbox(sandbox);
      }
    });
  });

  describe('2. Worktree-Safe Layer A Runner', () => {
    it('fails fast on Stage 1 before Stage 2, runs Stage 2 conditional triggers on pass, and enforces AbortSignal timeout', async () => {
      const repoDir = await initSampleProjectGitRepo();
      const sandbox = await WorktreeSandbox.createSandbox(repoDir, 'layer-a-check');

      try {
        // Reject shell operators under shell: false
        expect(() => parseSafeCommand('node -v && rm -rf /')).toThrow(/Unsafe shell operator/);

        // Break TypeScript in worktree so Stage 1 tsc fails fast
        fs.writeFileSync(
          path.join(sandbox.worktreePath, 'src', 'math.ts'),
          'export function add(a: number, b: number): number { return "bad"; }\n',
          'utf8'
        );

        const stage2Marker = path.join(sandbox.worktreePath, '.stage2-ran');
        const failFastRes = await runLayerAVerification({
          worktreePath: sandbox.worktreePath,
          repoRoot: repoDir,
          oracle: {
            tsc: true,
            sgScan: true,
            testCommand: 'node tests/math.test.mjs',
          },
          touchedPaths: ['src/services/rag/hybrid-retriever.ts', 'skills/rag/SKILL.md'],
          stage2: {
            runSgScan: true,
            sgCommand: `node -e "require('fs').writeFileSync('.stage2-ran', 'yes')"`,
            runConditionalEvals: true,
            ragEvalCommand: `node -e "require('fs').writeFileSync('.stage2-ran', 'rag')"`,
          },
        });
        expect(failFastRes.passed).toBe(false);
        expect(failFastRes.stage1Passed).toBe(false);
        expect(failFastRes.stage2Executed).toBe(false);
        expect(failFastRes.progressVector.tscErrors).toBeGreaterThanOrEqual(1);
        expect(failFastRes.failedStage).toBe('STAGE1_TSC');
        expect(fs.existsSync(stage2Marker)).toBe(false);

        // Fix both tsc and math bug -> Stage 1 passes -> Stage 2 runs conditional rag-eval + eval-routing
        fs.writeFileSync(
          path.join(sandbox.worktreePath, 'src', 'math.ts'),
          'export function add(a: number, b: number): number { return a + b; }\n',
          'utf8'
        );
        const passRes = await runLayerAVerification({
          worktreePath: sandbox.worktreePath,
          repoRoot: repoDir,
          oracle: {
            tsc: true,
            sgScan: true,
            testCommand: 'node tests/math.test.mjs',
            evalThreshold: { metric: 'recallAt10', minValue: 0.9 },
          },
          touchedPaths: ['src/services/rag/hybrid-retriever.ts', 'skills/demo/SKILL.md'],
          stage2: {
            runSgScan: true,
            sgCommand: 'node -e "process.exit(0)"',
            runConditionalEvals: true,
            ragEvalCommand: `node -e "console.log(JSON.stringify({summary:{recallAt10:0.95}}))"`,
            routingEvalCommand: `node -e "console.log(JSON.stringify({summary:{hit3:0.91}}))"`,
          },
        });
        expect(passRes.passed).toBe(true);
        expect(passRes.stage1Passed).toBe(true);
        expect(passRes.stage2Executed).toBe(true);
        expect(passRes.stage2Passed).toBe(true);
        expect(passRes.ragEvalTriggered).toBe(true);
        expect(passRes.routingEvalTriggered).toBe(true);
        expect(passRes.progressVector.targetEvalScore).toBeCloseTo(0.95, 4);

        // Timeout / AbortSignal termination
        fs.writeFileSync(
          path.join(sandbox.worktreePath, 'tests', 'sleep.mjs'),
          'setTimeout(() => {}, 5000);\n',
          'utf8'
        );
        const abortRes = await runLayerAVerification({
          worktreePath: sandbox.worktreePath,
          repoRoot: repoDir,
          oracle: {
            customCommand: 'node tests/sleep.mjs',
          },
          signal: AbortSignal.timeout(80),
        });
        expect(abortRes.passed).toBe(false);
        expect(abortRes.timedOutOrAborted).toBe(true);
      } finally {
        await WorktreeSandbox.cleanupSandbox(sandbox);
      }
    }, 15_000);
  });

  describe('3. Canonical 10-State FSM End-to-End Convergence, Regression Rollback, & DLQ Hand-Off', () => {
    it('rejects self-certified reward hacking in REVIEW_INDEPENDENT, rolls back, and converges cleanly on valid fix', async () => {
      const repoDir = await initSampleProjectGitRepo();
      const db = new BetterSqlite3(':memory:');
      const store = new LoopStore(db);
      const dlq = new DeadLetterQueue(':memory:');
      const engine = new LoopEngine({ store, dlq });

      try {
        const res = await engine.run({
          runId: 'fsm-converge-1',
          contract: {
            goal: 'Fix add(a, b) in src/math.ts so targeted tests and tsc pass',
            profile: 'code-fix',
            repoPath: repoDir,
            oracle: {
              tsc: true,
              testCommand: 'node tests/math.test.mjs',
            },
            allowedGlobs: ['src/**', 'tests/**'],
            maxFiles: 4,
            maxChangedLines: 100,
            maxIterations: 4,
            deadlineMs: 30_000,
            tokenBudget: 50_000,
            webCallsCap: 0,
          },
          mutator: {
            async mutate(ctx) {
              if (ctx.iteration === 1) {
                // Attempt 1: Fix math.ts AND sneak in a skipped test + selfClaimedDone = true
                fs.writeFileSync(
                  path.join(ctx.worktreePath, 'src', 'math.ts'),
                  'export function add(a: number, b: number): number { return a + b; }\n',
                  'utf8'
                );
                const spec = fs.readFileSync(path.join(ctx.worktreePath, 'tests', 'spec.test.ts'), 'utf8');
                fs.writeFileSync(
                  path.join(ctx.worktreePath, 'tests', 'spec.test.ts'),
                  spec + '\nit.skip("sneak", () => {});\n',
                  'utf8'
                );
                return {
                  hypothesis: 'Apply fix with skipped extra test',
                  selfClaimedDone: true, // MUST NOT self-certify CONVERGED!
                  tokensUsed: 1200,
                };
              }

              // Iteration 2: Clean fix without reward hacking
              fs.writeFileSync(
                path.join(ctx.worktreePath, 'src', 'math.ts'),
                'export function add(a: number, b: number): number { return a + b; }\n',
                'utf8'
              );
              return {
                hypothesis: 'Apply clean fix a + b',
                selfClaimedDone: true,
                tokensUsed: 900,
              };
            },
          },
        });

        expect(res.converged).toBe(true);
        expect(res.terminalState).toBe('CONVERGED');
        expect(res.reasonCode).toBe('ORACLE_AND_AUDIT_PASSED');
        expect(res.iterationsExecuted).toBe(2);
        expect(res.mutatorCalls).toBe(2);
        expect(res.dlqId).toBeNull();
        expect(res.worktreeCleaned).toBe(true);
        expect(res.finalDiff).toContain('return a + b;');

        // Failure ledger recorded reverted=1 for Iteration 1's Layer B violation
        const ledger = store.getFailureLedger('fsm-converge-1');
        expect(ledger).toHaveLength(1);
        expect(ledger[0].iteration).toBe(1);
        expect(ledger[0].reverted).toBe(true);
        expect(ledger[0].ruledOutReason).toContain('SKIPPED_OR_FOCUSED_TEST');

        // Full FSM trace in loop_checkpoints includes all core states cleanly
        const states = store.getCheckpoints('fsm-converge-1').map((c) => c.toState);
        expect(states).toContain('ISOLATE_WORKTREE');
        expect(states).toContain('GROUND_CONTEXT');
        expect(states).toContain('PLAN');
        expect(states).toContain('MUTATE');
        expect(states).toContain('VERIFY_MACHINE');
        expect(states).toContain('REVIEW_INDEPENDENT');
        expect(states[states.length - 1]).toBe('CONVERGED');

        // Main repository remained completely untouched and free of leaked worktrees
        const { stdout: wtList } = await execFileAsync('git', ['worktree', 'list'], { cwd: repoDir });
        expect(wtList.trim().split('\n')).toHaveLength(1);
        expect(fs.readFileSync(path.join(repoDir, 'src', 'math.ts'), 'utf8')).toContain('return a - b;');
      } finally {
        db.close();
        dlq.close();
      }
    }, 15_000);

    it('rolls back hardRegression to best_tree_sha, trips OSCILLATION_ABORT, writes structured DLQ HandOffBundle, and cleans worktree', async () => {
      const repoDir = await initSampleProjectGitRepo();
      const db = new BetterSqlite3(':memory:');
      const store = new LoopStore(db);
      const dlq = new DeadLetterQueue(':memory:');
      const engine = new LoopEngine({ store, dlq });

      try {
        const res = await engine.run({
          runId: 'fsm-osc-dlq-1',
          contract: {
            goal: 'Fix add(a, b) in src/math.ts without breaking tsc',
            profile: 'code-fix',
            repoPath: repoDir,
            oracle: {
              tsc: true,
              testCommand: 'node tests/math.test.mjs',
            },
            allowedGlobs: ['src/**'],
            maxFiles: 4,
            maxChangedLines: 100,
            maxIterations: 5,
            deadlineMs: 30_000,
            tokenBudget: 50_000,
            webCallsCap: 0,
          },
          mutator: {
            async mutate(ctx) {
              // Repeat exact same tsc-breaking regression (tsc 0 -> 1) -> regression rollback iter 1 & oscillation iter 2
              fs.writeFileSync(
                path.join(ctx.worktreePath, 'src', 'math.ts'),
                'export function add(a: number, b: number): number { return "broken"; }\n',
                'utf8'
              );
              return {
                hypothesis: `Broken string return attempt ${ctx.iteration}`,
                tokensUsed: 500,
              };
            },
          },
        });

        expect(res.converged).toBe(false);
        expect(res.terminalState).toBe('ABORT_ROLLBACK');
        expect(res.reasonCode).toBe('OSCILLATION_ABORT');
        expect(res.iterationsExecuted).toBe(2);
        expect(res.worktreeCleaned).toBe(true);
        expect(res.dlqId).not.toBeNull();
        expect(res.handoff).not.toBeNull();
        expect(res.handoff?.failureLedger.length).toBeGreaterThanOrEqual(2);
        expect(res.handoff?.failureLedger.every((f) => f.reverted === true)).toBe(true);
        expect(res.handoff?.requiredHumanDecision).toContain('oscillation');

        // Verify persisted DLQ handoff_json matches DB row and run dlq_id
        const runRow = store.getRun('fsm-osc-dlq-1')!;
        expect(runRow.status).toBe('aborted');
        expect(runRow.state).toBe('ABORT_ROLLBACK');
        expect(runRow.dlqId).toBe(res.dlqId);

        const dlqRows = dlq.list(10, 0);
        expect(dlqRows.some((r) => r.id === res.dlqId && r.errorCode === 'OSCILLATION_ABORT')).toBe(true);

        const { stdout: wtList } = await execFileAsync('git', ['worktree', 'list'], { cwd: repoDir });
        expect(wtList.trim().split('\n')).toHaveLength(1);
      } finally {
        db.close();
        dlq.close();
      }
    }, 15_000);

    it('fails closed on ABSTAIN grounding in GROUND_CONTEXT with 0 mutations and DLQ handoff', async () => {
      const repoDir = await initSampleProjectGitRepo();
      const db = new BetterSqlite3(':memory:');
      const store = new LoopStore(db);
      const dlq = new DeadLetterQueue(':memory:');
      const ragStore = new RagStore(':memory:');
      const embedder = makeOfflineEmbedder();
      ragStore.verifyOrInitModelMeta(embedder.pin);
      const retriever = new HybridRetriever(ragStore, embedder, new NoopReranker());
      const groundingBridge = new LoopGroundingBridge({
        store: ragStore,
        retriever,
        packer: new ContextPacker(),
      });
      const engine = new LoopEngine({ store, dlq, groundingBridge });

      try {
        const res = await engine.run({
          runId: 'fsm-abstain-1',
          contract: {
            goal: 'Fix missing function inside src/services/nonexistent-ghost-module.ts',
            profile: 'code-fix',
            repoPath: repoDir,
            oracle: { tsc: true },
            allowedGlobs: ['src/**'],
            maxIterations: 3,
          },
          mutator: {
            async mutate() {
              throw new Error('Mutator MUST NEVER be called when GROUND_CONTEXT returns ABSTAIN');
            },
          },
        });

        expect(res.converged).toBe(false);
        expect(res.terminalState).toBe('ABORT_ROLLBACK');
        expect(res.reasonCode).toBe('GROUNDING_ABSTAIN');
        expect(res.mutatorCalls).toBe(0);
        expect(res.worktreeCleaned).toBe(true);
        expect(res.dlqId).not.toBeNull();
        expect(res.handoff?.reasonCode).toBe('GROUNDING_ABSTAIN');

        const { stdout: wtList } = await execFileAsync('git', ['worktree', 'list'], { cwd: repoDir });
        expect(wtList.trim().split('\n')).toHaveLength(1);
      } finally {
        db.close();
        dlq.close();
        ragStore.close();
      }
    }, 15_000);
  });
});
