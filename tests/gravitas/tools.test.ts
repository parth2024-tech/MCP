import fs from 'fs';
import os from 'os';
import path from 'path';
import Database from 'better-sqlite3';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { Container } from '../../src/core/Container';
import { GravitasStore } from '../../src/services/gravitas/gravitas-store';
import type { BetterSqliteDb } from '../../src/services/loop/loop-store';
import GravitasContractTool from '../../src/tools/gravitas_contract';
import GravitasDecideTool from '../../src/tools/gravitas_decide';
import GravitasEvidenceTool from '../../src/tools/gravitas_evidence';
import GravitasGuardTool from '../../src/tools/gravitas_guard';
import GravitasVerifyTool from '../../src/tools/gravitas_verify';

describe('GRAVITAS MCP Tools', () => {
  let tmpDir: string;
  let db: Database.Database;
  let store: GravitasStore;
  let container: Container;
  let ctx: { container: Container; sessionId: string; agentId: string };

  beforeEach(() => {
    tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'gravitas-tools-'));
    fs.mkdirSync(path.join(tmpDir, 'src'), { recursive: true });
    fs.writeFileSync(path.join(tmpDir, 'src', 'app.ts'), 'export const x = 1;\n');

    db = new Database(':memory:');
    store = new GravitasStore(db as unknown as BetterSqliteDb, {
      anchorLogPath: path.join(tmpDir, 'anchors.jsonl'),
    });
    container = new Container();
    container.register('GravitasStore', store);
    container.register('OrchestrationDB', { getDB: () => db });
    ctx = { container, sessionId: 'sess-1', agentId: 'agent-1' };
  });

  afterEach(() => {
    db.close();
    fs.rmSync(tmpDir, { recursive: true, force: true });
  });

  it('marks agent-defined validators in receipt vs repo-config validators from .gravitas.json', async () => {
    fs.writeFileSync(
      path.join(tmpDir, '.gravitas.json'),
      JSON.stringify({
        validators: [{ id: 'repo-ok', command: ['node', '-e', 'process.exit(0)'] }],
      }),
    );

    const contractTool = new GravitasContractTool();
    const verifyTool = new GravitasVerifyTool();

    const cAgent = (await contractTool.validateAndExecute(
      {
        action: 'create',
        objective: 'Agent-defined validator test',
        allowed_write_scope: ['src'],
        acceptance_criteria: [{ id: 'ac1', description: 'ok', validator_id: 'adhoc' }],
        required_validators: ['adhoc'],
        validators: [{ id: 'adhoc', command: ['node', '-e', 'process.exit(0)'] }],
        repo_root: tmpDir,
      },
      ctx,
    )) as { contract: { contract_id: string } };

    const runAgent = (await verifyTool.validateAndExecute(
      { action: 'run_validator', contract_id: cAgent.contract.contract_id, validator_id: 'adhoc' },
      ctx,
    )) as { authority: string };
    expect(runAgent.authority).toBe('agent-defined');

    const receiptAgent = (await verifyTool.validateAndExecute(
      { action: 'completion_gate', contract_id: cAgent.contract.contract_id },
      ctx,
    )) as { receipt: { has_agent_defined_validators: boolean; formatted_verdict: string } };
    expect(receiptAgent.receipt.has_agent_defined_validators).toBe(true);
    expect(receiptAgent.receipt.formatted_verdict).toContain('[agent-defined validators]');

    const cRepo = (await contractTool.validateAndExecute(
      {
        action: 'create',
        objective: 'Repo-config validator test',
        allowed_write_scope: ['src'],
        acceptance_criteria: [{ id: 'ac1', description: 'ok', validator_id: 'repo-ok' }],
        required_validators: ['repo-ok'],
        repo_root: tmpDir,
      },
      ctx,
    )) as { contract: { contract_id: string } };

    const runRepo = (await verifyTool.validateAndExecute(
      { action: 'run_validator', contract_id: cRepo.contract.contract_id, validator_id: 'repo-ok' },
      ctx,
    )) as { authority: string };
    expect(runRepo.authority).toBe('repo-config');

    const receiptRepo = (await verifyTool.validateAndExecute(
      { action: 'completion_gate', contract_id: cRepo.contract.contract_id },
      ctx,
    )) as { receipt: { has_agent_defined_validators: boolean; verdict: string } };
    expect(receiptRepo.receipt.verdict).toBe('PASS');
    expect(receiptRepo.receipt.has_agent_defined_validators).toBe(false);
  });

  it('handles failing validator, missing required validator, and validator timeout', async () => {
    const contractTool = new GravitasContractTool();
    const verifyTool = new GravitasVerifyTool();

    const created = (await contractTool.validateAndExecute(
      {
        action: 'create',
        objective: 'Failure and timeout handling',
        allowed_write_scope: ['src'],
        acceptance_criteria: [
          { id: 'ac-fail', description: 'fails', validator_id: 'v-fail' },
          { id: 'ac-missing', description: 'never run', validator_id: 'v-missing' },
        ],
        required_validators: ['v-fail', 'v-missing', 'v-timeout'],
        validators: [
          { id: 'v-fail', command: ['node', '-e', 'console.error("boom"); process.exit(1)'] },
          { id: 'v-timeout', command: ['node', '-e', 'setTimeout(() => {}, 2500)'], timeout_ms: 500 },
        ],
        repo_root: tmpDir,
      },
      ctx,
    )) as { contract: { contract_id: string } };
    const cid = created.contract.contract_id;

    const failRes = (await verifyTool.validateAndExecute(
      { action: 'run_validator', contract_id: cid, validator_id: 'v-fail' },
      ctx,
    )) as { success: boolean; verdict: string };
    expect(failRes.success).toBe(false);
    expect(failRes.verdict).toBe('FAIL');

    const timeoutRes = (await verifyTool.validateAndExecute(
      { action: 'run_validator', contract_id: cid, validator_id: 'v-timeout' },
      ctx,
    )) as { success: boolean; entry: { output_excerpt: string } };
    expect(timeoutRes.success).toBe(false);
    expect(timeoutRes.entry.output_excerpt).toContain('TIMEOUT');

    const gate = (await verifyTool.validateAndExecute(
      { action: 'completion_gate', contract_id: cid },
      ctx,
    )) as {
      success: boolean;
      receipt: {
        verdict: string;
        missing_validators: string[];
        criteria_status: Array<{ id: string; status: string }>;
      };
    };
    expect(gate.success).toBe(false);
    expect(gate.receipt.verdict).toBe('FAIL');
    expect(gate.receipt.missing_validators).toEqual(
      expect.arrayContaining(['v-fail', 'v-missing', 'v-timeout']),
    );
    expect(gate.receipt.criteria_status.find((c) => c.id === 'ac-missing')?.status).toBe('MISSING');
  });

  it('resolves GravitasStore lazily from OrchestrationDB when not pre-registered', async () => {
    const freshContainer = new Container();
    freshContainer.register('OrchestrationDB', { getDB: () => db });
    const freshCtx = { container: freshContainer, sessionId: 's2', agentId: 'a2' };

    const contractTool = new GravitasContractTool();
    const res = (await contractTool.validateAndExecute(
      {
        action: 'create',
        objective: 'Lazy store resolution',
        allowed_write_scope: ['src'],
        repo_root: tmpDir,
      },
      freshCtx,
    )) as { success: boolean };
    expect(res.success).toBe(true);
    expect(freshContainer.has('GravitasStore')).toBe(true);
  });

  it('blocks duplicate failure and unblocks after resolve_failure', async () => {
    const contractTool = new GravitasContractTool();
    const decideTool = new GravitasDecideTool();
    const guardTool = new GravitasGuardTool();
    const evidenceTool = new GravitasEvidenceTool();

    const created = (await contractTool.validateAndExecute(
      {
        action: 'create',
        objective: 'Failure resolution flow',
        allowed_write_scope: ['src'],
        repo_root: tmpDir,
      },
      ctx,
    )) as { contract: { contract_id: string } };
    const cid = created.contract.contract_id;

    await decideTool.validateAndExecute({ contract_id: cid, signals: { files: 1 } }, ctx);

    const g1 = (await guardTool.validateAndExecute(
      {
        contract_id: cid,
        tool: 'run_command',
        kind: 'execute',
        mutation: 'none',
        command: 'git status',
      },
      ctx,
    )) as { decision: string; fingerprint: string };
    expect(g1.decision).toBe('allow');

    await evidenceTool.validateAndExecute(
      {
        action: 'record_failure',
        contract_id: cid,
        fingerprint: g1.fingerprint,
        output_excerpt: 'transient error',
      },
      ctx,
    );

    const gBlocked = (await guardTool.validateAndExecute(
      {
        contract_id: cid,
        tool: 'run_command',
        kind: 'execute',
        mutation: 'none',
        command: 'git status',
      },
      ctx,
    )) as { decision: string; reason_code: string };
    expect(gBlocked.decision).toBe('deny');
    expect(gBlocked.reason_code).toBe('DUPLICATE_FAILED_ACTION');

    await evidenceTool.validateAndExecute(
      {
        action: 'resolve_failure',
        contract_id: cid,
        fingerprint: g1.fingerprint,
        resolution_note: 'fixed repo state',
      },
      ctx,
    );

    const gUnblocked = (await guardTool.validateAndExecute(
      {
        contract_id: cid,
        tool: 'run_command',
        kind: 'execute',
        mutation: 'none',
        command: 'git status',
      },
      ctx,
    )) as { decision: string };
    expect(gUnblocked.decision).toBe('allow');
  });
});
