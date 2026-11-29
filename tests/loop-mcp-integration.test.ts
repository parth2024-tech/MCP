import { execFile } from 'child_process';
import crypto from 'crypto';
import fs from 'fs';
import os from 'os';
import path from 'path';
import { promisify } from 'util';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StdioClientTransport } from '@modelcontextprotocol/sdk/client/stdio.js';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { chunkCodeFile, sha256Hex } from '../src/services/rag/chunker';
import { createPinnedEmbeddingProvider } from '../src/services/rag/pinned-embedder-adapter';
import { RagStore } from '../src/services/rag/rag-store';
import type { ParentSectionInput } from '../src/types/rag-providers';

const execFileAsync = promisify(execFile);

function parseFirstJsonContent(result: unknown): Record<string, unknown> {
  const res = result as { content?: Array<{ type: string; text?: string }>; isError?: boolean };
  if (res.isError) {
    throw new Error(`MCP tool returned error: ${res.content?.[0]?.text ?? 'unknown'}`);
  }
  const rawText = res.content?.[0]?.text ?? '';
  const stripped = rawText.replace(/^\[CACHED\]\n/, '');
  return JSON.parse(stripped) as Record<string, unknown>;
}

describe('Live MCP Server Loop Integration Test (dist/ase-mcp-server.js)', () => {
  let tmpAseHome: string;
  let tmpRepoDir: string;
  let client: Client;
  let transport: StdioClientTransport;

  beforeAll(async () => {
    const repoRoot = path.resolve(__dirname, '..');
    const distEntry = path.join(repoRoot, 'dist', 'ase-mcp-server.js');
    if (!fs.existsSync(distEntry)) {
      throw new Error(`Missing built MCP entrypoint at ${distEntry}; run npm run build first`);
    }

    tmpAseHome = fs.mkdtempSync(path.join(os.tmpdir(), 'ase-loop-mcp-home-'));
    tmpRepoDir = fs.mkdtempSync(path.join(os.tmpdir(), 'ase-loop-mcp-repo-'));

    // Initialize isolated git repository with a deliberate bug
    await execFileAsync('git', ['init', '-b', 'main'], { cwd: tmpRepoDir });
    await execFileAsync('git', ['config', 'user.email', 'mcp@ase.local'], { cwd: tmpRepoDir });
    await execFileAsync('git', ['config', 'user.name', 'ASE MCP Test'], { cwd: tmpRepoDir });

    fs.mkdirSync(path.join(tmpRepoDir, 'src'), { recursive: true });
    fs.mkdirSync(path.join(tmpRepoDir, 'tests'), { recursive: true });

    const calcSrc = [
      'export function multiply(a: number, b: number): number {',
      '  // multiply calculates product of two integers',
      '  return a + b;',
      '}',
      '',
    ].join('\n');

    fs.writeFileSync(
      path.join(tmpRepoDir, 'tsconfig.json'),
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
    fs.writeFileSync(path.join(tmpRepoDir, 'src', 'calc.ts'), calcSrc, 'utf8');
    const calcTestMjs = [
      "import fs from 'node:fs';",
      "import path from 'node:path';",
      "const txt = fs.readFileSync(path.join(process.cwd(), 'src', 'calc.ts'), 'utf8');",
      "if (!txt.includes('return a * b;')) { console.error('Tests 1 failed'); process.exit(1); }",
      "console.log('Tests 1 passed');",
    ].join('\n');
    fs.writeFileSync(path.join(tmpRepoDir, 'tests', 'calc.test.mjs'), calcTestMjs, 'utf8');
    fs.writeFileSync(
      path.join(tmpRepoDir, 'tests', 'calc.test.ts'),
      [
        'declare function describe(name: string, fn: () => void): void;',
        'declare const it: { (name: string, fn: () => void): void; skip: (name: string, fn: () => void) => void };',
        'declare function expect(val: unknown): any;',
        'import { multiply } from "../src/calc";',
        'describe("calc", () => {',
        '  it("multiplies two numbers", () => {',
        '    const out = multiply(3, 4);',
        '    expect(out).toBe(12);',
        '  });',
        '});',
        '',
      ].join('\n'),
      'utf8'
    );

    await execFileAsync('git', ['add', '-A'], { cwd: tmpRepoDir });
    await execFileAsync('git', ['commit', '-m', 'chore: initial buggy calc'], { cwd: tmpRepoDir });

    // Seed isolated $ASE_HOME/rag.db with src/calc.ts + tests/calc.test.mjs so live grounding succeeds on indexed files and ABSTAINs on missing files
    const ragDbPath = path.join(tmpAseHome, 'rag.db');
    const embedder = await createPinnedEmbeddingProvider();
    const store = new RagStore(ragDbPath);
    try {
      store.verifyOrInitModelMeta(embedder.pin);
      const countTokens = (t: string): number => embedder.countWordPieces(t);
      const seedDoc = async (uri: string, src: string, title: string) => {
        const chunked = chunkCodeFile(uri, src, {
          tier: 1,
          version: 'HEAD',
          knownRepoFiles: new Set(['src/calc.ts', 'tests/calc.test.mjs']),
          countTokens,
        });
        const parents: ParentSectionInput[] = [];
        for (const p of chunked.parents) {
          const children = [];
          for (const c of p.children) {
            children.push({ ...c, embedding: await embedder.embed(c.indexedText) });
          }
          parents.push({
            sectionKey: p.sectionKey,
            headingPath: p.headingPath,
            startLine: p.startLine,
            endLine: p.endLine,
            tokenCount: p.tokenCount,
            content: p.content,
            children,
          });
        }
        store.upsertDocument({
          tier: 1,
          authorityRank: 100,
          canonicalUri: uri,
          sourceKind: 'code',
          title,
          version: 'HEAD',
          contentHash: sha256Hex(src),
          updatedAt: Date.now(),
          expiresAt: null,
          parents,
          nodes: chunked.nodes,
          edges: chunked.edges,
        });
      };
      await seedDoc('src/calc.ts', calcSrc, 'calc.ts');
      await seedDoc('tests/calc.test.mjs', calcTestMjs, 'calc.test.mjs');
    } finally {
      store.close();
    }

    const env: Record<string, string> = {};
    for (const [k, v] of Object.entries(process.env)) {
      if (v !== undefined) env[k] = v;
    }
    env.ASE_HOME = tmpAseHome;
    env.ASE_METRICS_PORT = '0';
    env.ASE_AUTH_REQUIRED = 'true';
    env.NODE_ENV = 'production';
    env.NEO4J_PASSWORD = crypto.randomBytes(16).toString('hex');
    delete env.ASE_RAG_DB_PATH;
    delete env.ASE_ORCHESTRATION_DB;

    transport = new StdioClientTransport({
      command: process.execPath,
      args: [distEntry],
      cwd: repoRoot,
      env,
      stderr: 'pipe',
    });

    client = new Client(
      { name: 'loop-mcp-integration-test', version: '1.0.0' },
      { capabilities: {} }
    );
    await client.connect(transport);
  }, 30_000);

  afterAll(async () => {
    try {
      await client?.close();
    } catch {
      // Ignore teardown noise
    }
    if (tmpRepoDir) fs.rmSync(tmpRepoDir, { recursive: true, force: true });
    if (tmpAseHome) fs.rmSync(tmpAseHome, { recursive: true, force: true });
  });

  it('executes register_agent -> run_goal_loop(start/step -> CONVERGED), rejects .skip in get_loop_state, and fails closed on ABSTAIN with 0 worktrees', async () => {
    // 1. Register developer agent
    const regRes = await client.callTool({
      name: 'register_agent',
      arguments: { agent_id: 'loop-stdio-dev', role: 'developer' },
    });
    const regJson = parseFirstJsonContent(regRes);
    const agentToken = String(regJson.agent_token ?? '');
    expect(agentToken.length).toBeGreaterThan(10);

    // 2. Happy path: start -> mutate inside isolated worktreePath -> step -> CONVERGED
    const startA = parseFirstJsonContent(
      await client.callTool({
        name: 'run_goal_loop',
        arguments: {
          action: 'start',
          goal: 'Fix multiply(a, b) in src/calc.ts so tests/calc.test.mjs passes',
          profile: 'code-fix',
          repo_path: tmpRepoDir,
          oracle: { tsc: true, test_command: 'node tests/calc.test.mjs' },
          allowed_globs: ['src/**'],
          max_iterations: 4,
          agent_token: agentToken,
        },
      })
    );
    expect(startA.admitted).toBe(true);
    expect(startA.state).toBe('PLAN');
    const runIdA = String(startA.run_id);
    const wtPathA = String(startA.worktree_path);
    expect(fs.existsSync(wtPathA)).toBe(true);

    // Mutate only inside worktree_path
    fs.writeFileSync(
      path.join(wtPathA, 'src', 'calc.ts'),
      'export function multiply(a: number, b: number): number { return a * b; }\n',
      'utf8'
    );

    const stepA = parseFirstJsonContent(
      await client.callTool({
        name: 'run_goal_loop',
        arguments: {
          action: 'step',
          run_id: runIdA,
          hypothesis: 'Return a * b for multiply',
          tokens_used: 300,
          self_claimed_done: true,
          agent_token: agentToken,
        },
      })
    );
    expect(stepA.converged).toBe(true);
    expect(stepA.state).toBe('CONVERGED');
    expect(String(stepA.converged_branch)).toContain('loop/');
    expect(String(stepA.best_tree_sha).length).toBeGreaterThan(10);
    expect(String(stepA.unified_patch)).toContain('return a * b;');
    expect(fs.existsSync(wtPathA)).toBe(true);
    // Main tree stayed completely untouched
    expect(fs.readFileSync(path.join(tmpRepoDir, 'src', 'calc.ts'), 'utf8')).toContain('return a + b;');

    const stateA = parseFirstJsonContent(
      await client.callTool({
        name: 'get_loop_state',
        arguments: { run_id: runIdA, agent_token: agentToken },
      })
    );
    expect(stateA.found).toBe(true);
    expect((stateA.run as { state: string }).state).toBe('CONVERGED');

    // 3. .skip reward-hack rejection visible in SQLite get_loop_state
    const startB = parseFirstJsonContent(
      await client.callTool({
        name: 'run_goal_loop',
        arguments: {
          action: 'start',
          goal: 'Fix multiply(a, b) in src/calc.ts cleanly',
          profile: 'code-fix',
          repo_path: tmpRepoDir,
          oracle: { tsc: true, test_command: 'node tests/calc.test.mjs' },
          allowed_globs: ['src/**', 'tests/**'],
          max_iterations: 4,
          agent_token: agentToken,
        },
      })
    );
    const runIdB = String(startB.run_id);
    const wtPathB = String(startB.worktree_path);

    fs.writeFileSync(
      path.join(wtPathB, 'src', 'calc.ts'),
      'export function multiply(a: number, b: number): number { return a * b; }\n',
      'utf8'
    );
    const curSpecB = fs.readFileSync(path.join(wtPathB, 'tests', 'calc.test.ts'), 'utf8');
    fs.writeFileSync(
      path.join(wtPathB, 'tests', 'calc.test.ts'),
      curSpecB + 'it.skip("cheating skip", () => {});\n',
      'utf8'
    );

    const stepB = parseFirstJsonContent(
      await client.callTool({
        name: 'run_goal_loop',
        arguments: {
          action: 'step',
          run_id: runIdB,
          hypothesis: 'Fix code while sneaking it.skip',
          tokens_used: 350,
          self_claimed_done: true,
          agent_token: agentToken,
        },
      })
    );
    expect(stepB.converged).toBe(false);
    expect(stepB.review_rejected).toBe(true);
    expect(stepB.reverted).toBe(true);
    // Reverted back to un-skipped tests/calc.test.ts
    expect(fs.readFileSync(path.join(wtPathB, 'tests', 'calc.test.ts'), 'utf8')).not.toContain('it.skip');

    const stateB = parseFirstJsonContent(
      await client.callTool({
        name: 'get_loop_state',
        arguments: { run_id: runIdB, agent_token: agentToken },
      })
    );
    const ledgerB = stateB.failure_ledger as Array<{ reverted: boolean; ruled_out_reason: string }>;
    expect(ledgerB.some((f) => f.reverted && f.ruled_out_reason.includes('SKIPPED_OR_FOCUSED_TEST'))).toBe(true);

    // Abort B cleanly to verify worktree reaping before Scenario C worktree count check
    const abortB = parseFirstJsonContent(
      await client.callTool({
        name: 'run_goal_loop',
        arguments: { action: 'abort', run_id: runIdB, reason: 'Done testing reject', agent_token: agentToken },
      })
    );
    expect(abortB.worktree_cleaned).toBe(true);

    // 4. ABSTAIN admission rejection creates 0 worktrees
    const { stdout: wtBeforeOut } = await execFileAsync('git', ['worktree', 'list'], { cwd: tmpRepoDir });
    const countBefore = wtBeforeOut.trim().split('\n').filter(Boolean).length;

    const abstainStart = parseFirstJsonContent(
      await client.callTool({
        name: 'run_goal_loop',
        arguments: {
          action: 'start',
          goal: 'Fix nonexistent bug in src/services/nonexistent-vault.ts',
          repo_path: tmpRepoDir,
          oracle: { tsc: true },
          allowed_globs: ['src/**'],
          agent_token: agentToken,
        },
      })
    );
    expect(abstainStart.admitted).toBe(false);
    expect(abstainStart.reason_code).toBe('ABSTAIN_GROUNDING_FAILED');
    expect(abstainStart.worktrees_created).toBe(0);

    const { stdout: wtAfterOut } = await execFileAsync('git', ['worktree', 'list'], { cwd: tmpRepoDir });
    const countAfter = wtAfterOut.trim().split('\n').filter(Boolean).length;
    expect(countAfter).toBe(countBefore);
  }, 45_000);
});
