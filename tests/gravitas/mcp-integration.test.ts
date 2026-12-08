import { execFileSync, spawnSync } from 'child_process';
import fs from 'fs';
import os from 'os';
import path from 'path';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StdioClientTransport } from '@modelcontextprotocol/sdk/client/stdio.js';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';

function parseFirstJson(result: unknown): Record<string, unknown> {
  const res = result as { content?: Array<{ type: string; text?: string }>; isError?: boolean };
  if (res.isError) {
    throw new Error(`MCP error: ${res.content?.[0]?.text ?? 'unknown'}`);
  }
  const text = (res.content?.[0]?.text ?? '').replace(/^\[CACHED\]\n/, '');
  return JSON.parse(text) as Record<string, unknown>;
}

describe('GRAVITAS Live MCP Server & Hook Enforcement Integration', () => {
  let tmpAseHome: string;
  let tmpRepoDir: string;
  let client: Client;
  let transport: StdioClientTransport;
  let agentToken: string;

  beforeAll(async () => {
    const repoRoot = path.resolve(__dirname, '..', '..');
    const distEntry = path.join(repoRoot, 'dist', 'ase-mcp-server.js');
    if (!fs.existsSync(distEntry)) {
      throw new Error(`Missing ${distEntry}; run npm run build first`);
    }

    tmpAseHome = fs.mkdtempSync(path.join(os.tmpdir(), 'gravitas-mcp-home-'));
    tmpRepoDir = fs.mkdtempSync(path.join(os.tmpdir(), 'gravitas-mcp-repo-'));
    fs.mkdirSync(path.join(tmpRepoDir, 'src'), { recursive: true });
    fs.writeFileSync(path.join(tmpRepoDir, 'src', 'index.ts'), 'export const ok = true;\n');
    fs.writeFileSync(path.join(tmpRepoDir, 'README.md'), '# Test Repo\n');

    execFileSync('git', ['init'], { cwd: tmpRepoDir });
    execFileSync('git', ['config', 'user.email', 'test@example.com'], { cwd: tmpRepoDir });
    execFileSync('git', ['config', 'user.name', 'Test'], { cwd: tmpRepoDir });
    execFileSync('git', ['add', '.'], { cwd: tmpRepoDir });
    execFileSync('git', ['commit', '-m', 'init'], { cwd: tmpRepoDir });

    transport = new StdioClientTransport({
      command: process.execPath,
      args: [distEntry],
      env: {
        ...process.env,
        ASE_HOME: tmpAseHome,
        NODE_ENV: 'development',
        ASE_LOG_LEVEL: 'error',
      },
      stderr: 'pipe',
    });

    client = new Client({ name: 'gravitas-integration-client', version: '1.0.0' });
    await client.connect(transport);

    const regRes = await client.callTool({
      name: 'register_agent',
      arguments: { agent_id: 'gravitas-tester', role: 'developer' },
    });
    const regData = parseFirstJson(regRes);
    agentToken = regData.agent_token as string;
  }, 30_000);

  afterAll(async () => {
    await client?.close();
    fs.rmSync(tmpAseHome, { recursive: true, force: true });
    fs.rmSync(tmpRepoDir, { recursive: true, force: true });
  });

  it('drives full MCP workflow: contract -> decide -> read -> guard -> verify -> completion_gate', async () => {
    const created = parseFirstJson(
      await client.callTool({
        name: 'gravitas_contract',
        arguments: {
          agent_token: agentToken,
          action: 'create',
          objective: 'Live MCP integration test',
          mode: 'implement',
          allowed_write_scope: ['src'],
          acceptance_criteria: [{ id: 'ac1', description: 'node pass', validator_id: 'v1' }],
          required_validators: ['v1'],
          validators: [{ id: 'v1', command: ['node', '-e', 'process.exit(0)'] }],
          repo_root: tmpRepoDir,
        },
      }),
    );
    expect(created.success).toBe(true);
    const contractId = (created.contract as { contract_id: string }).contract_id;

    const decided = parseFirstJson(
      await client.callTool({
        name: 'gravitas_decide',
        arguments: {
          agent_token: agentToken,
          contract_id: contractId,
          signals: { files: 1, trivial: true },
        },
      }),
    );
    expect((decided.decision as { planning: string }).planning).toBe('direct');

    await client.callTool({
      name: 'gravitas_evidence',
      arguments: {
        agent_token: agentToken,
        action: 'record_read',
        contract_id: contractId,
        paths: ['src/index.ts'],
      },
    });

    const guardAllow = parseFirstJson(
      await client.callTool({
        name: 'gravitas_guard',
        arguments: {
          agent_token: agentToken,
          contract_id: contractId,
          tool: 'replace_file_content',
          kind: 'write',
          mutation: 'scoped',
          paths: ['src/index.ts'],
        },
      }),
    );
    expect(guardAllow.decision).toBe('allow');

    await client.callTool({
      name: 'gravitas_verify',
      arguments: {
        agent_token: agentToken,
        action: 'run_validator',
        contract_id: contractId,
        validator_id: 'v1',
      },
    });

    const gate = parseFirstJson(
      await client.callTool({
        name: 'gravitas_verify',
        arguments: {
          agent_token: agentToken,
          action: 'completion_gate',
          contract_id: contractId,
        },
      }),
    );
    expect(gate.success).toBe(true);
    expect((gate.receipt as { verdict: string }).verdict).toBe('PASS');
  }, 30_000);

  it('Phase 5 Hook Enforcement: blocks an agent that never calls any Gravitas MCP tool', async () => {
    const repoRoot = path.resolve(__dirname, '..', '..');
    const preToolScript = path.join(repoRoot, 'plugins', 'gravitas-antigravity', 'scripts', 'pre-tool.mjs');
    const stopGateScript = path.join(repoRoot, 'plugins', 'gravitas-antigravity', 'scripts', 'stop-gate.mjs');
    const cliEntry = path.join(repoRoot, 'dist', 'src', 'cli', 'gravitas-cli.js');
    const hookAseHome = fs.mkdtempSync(path.join(os.tmpdir(), 'gravitas-hook-home-'));

    try {
      const env = { ...process.env, ASE_HOME: hookAseHome, NODE_ENV: 'test' };
      // Create a contract via CLI (simulating session initialization)
      const initRes = spawnSync(
        process.execPath,
        [
          cliEntry,
          'contract',
          'create',
          '--contract',
          'hook_sess_1',
          '--session',
          'conv_xyz',
          '--objective',
          'Enforce hooks without MCP calls',
          '--scope',
          'src',
          '--repo',
          tmpRepoDir,
        ],
        { env, encoding: 'utf8' },
      );
      expect(initRes.status).toBe(0);

      // Scripted agent tries an out-of-scope write directly via PreToolUse hook (never called gravitas_guard!)
      const outOfScope = spawnSync(process.execPath, [preToolScript], {
        env,
        input: JSON.stringify({
          conversation_id: 'conv_xyz',
          toolCall: {
            name: 'write_to_file',
            args: { TargetFile: 'README.md' },
          },
        }),
        encoding: 'utf8',
      });
      expect(outOfScope.status).toBe(2);
      const outJson = JSON.parse(outOfScope.stdout) as { decision: string; reason_code: string };
      expect(outJson.decision).toBe('deny');
      expect(outJson.reason_code).toBe('OUTSIDE_WRITE_SCOPE');

      // Scripted agent reads in-scope file via view_file (auto-grounded by hook) -> write allowed
      const viewRes = spawnSync(process.execPath, [preToolScript], {
        env,
        input: JSON.stringify({
          conversation_id: 'conv_xyz',
          toolCall: { name: 'view_file', args: { AbsolutePath: 'src/index.ts' } },
        }),
        encoding: 'utf8',
      });
      expect(viewRes.status).toBe(0);

      const inScope = spawnSync(process.execPath, [preToolScript], {
        env,
        input: JSON.stringify({
          conversation_id: 'conv_xyz',
          toolCall: { name: 'replace_file_content', args: { TargetFile: 'src/index.ts' } },
        }),
        encoding: 'utf8',
      });
      expect(inScope.status).toBe(0);
      expect((JSON.parse(inScope.stdout) as { decision: string }).decision).toBe('allow');

      // Stop hook passes when no acceptance criteria failed/missing
      const stopRes = spawnSync(process.execPath, [stopGateScript], {
        env,
        input: JSON.stringify({ conversation_id: 'conv_xyz' }),
        encoding: 'utf8',
      });
      expect(stopRes.status).toBe(0);

      // Stop hook blocks (exit 2, decision: 'continue') when contract has unverified criteria
      const createUnverified = await client.callTool({
        name: 'gravitas_contract',
        arguments: {
          agent_token: agentToken,
          action: 'create',
          contract_id: 'hook_unverified_1',
          session_id: 'conv_unverified',
          objective: 'Unverified contract must block stop-gate',
          allowed_write_scope: ['src'],
          acceptance_criteria: [{ id: 'ac1', description: 'tests', validator_id: 'v1' }],
          required_validators: ['v1'],
          repo_root: tmpRepoDir,
        },
      });
      expect(parseFirstJson(createUnverified).success).toBe(true);
      const stopFail = spawnSync(process.execPath, [stopGateScript], {
        env: { ...process.env, ASE_HOME: tmpAseHome, NODE_ENV: 'test' },
        input: JSON.stringify({ conversation_id: 'conv_unverified' }),
        encoding: 'utf8',
      });
      expect(stopFail.status).toBe(2);
      const stopFailJson = JSON.parse(stopFail.stdout) as { decision: string };
      expect(stopFailJson.decision).toBe('continue');
    } finally {
      fs.rmSync(hookAseHome, { recursive: true, force: true });
    }
  });
});
