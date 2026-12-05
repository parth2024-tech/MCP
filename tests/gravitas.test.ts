import fs from 'fs';
import os from 'os';
import path from 'path';
import Database from 'better-sqlite3';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { Container } from '../src/core/Container';
import {
  classifyShellCommand,
  decidePlanningPolicy,
  evaluateAction,
} from '../src/services/gravitas/gravitas-policy';
import { GravitasStore } from '../src/services/gravitas/gravitas-store';
import type { BetterSqliteDb } from '../src/services/loop/loop-store';
import GravitasContractTool from '../src/tools/gravitas_contract';
import GravitasDecideTool from '../src/tools/gravitas_decide';
import GravitasEvidenceTool from '../src/tools/gravitas_evidence';
import GravitasGuardTool from '../src/tools/gravitas_guard';
import GravitasVerifyTool from '../src/tools/gravitas_verify';

describe('GRAVITAS Reliability Runtime', () => {
  let tmpDir: string;
  let db: Database.Database;
  let store: GravitasStore;
  let container: Container;

  beforeEach(() => {
    tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'gravitas-test-'));
    fs.mkdirSync(path.join(tmpDir, 'src'), { recursive: true });
    fs.mkdirSync(path.join(tmpDir, 'secrets'), { recursive: true });
    fs.writeFileSync(path.join(tmpDir, 'src', 'app.ts'), 'export const x = 1;\n');
    fs.writeFileSync(path.join(tmpDir, 'secrets', 'key.txt'), 'top-secret\n');

    db = new Database(':memory:');
    store = new GravitasStore(db as unknown as BetterSqliteDb);
    container = new Container();
    container.register('GravitasStore', store);
    container.register('OrchestrationDB', { getDB: () => db });
  });

  afterEach(() => {
    db.close();
    fs.rmSync(tmpDir, { recursive: true, force: true });
  });

  describe('Planning Policy (decidePlanningPolicy)', () => {
    it('selects direct for trivial localized changes', () => {
      const rec = decidePlanningPolicy({ trivial: true, files: 1 });
      expect(rec.planning).toBe('direct');
      expect(rec.context_depth).toBe('target');
      expect(rec.verification_depth).toBe('targeted');
      expect(rec.delegation).toBe('none');
      expect(rec.reason_codes).toContain('trivial-localized');
    });

    it('overrides trivial when high-stakes signals are present', () => {
      const rec = decidePlanningPolicy({ trivial: true, security: true, strict: true });
      expect(rec.planning).toBe('deep');
      expect(rec.verification_depth).toBe('full');
      expect(rec.delegation).toBe('test-adversary');
      expect(rec.reason_codes).toContain('security');
    });

    it('selects compact for multiple files / shared module', () => {
      const rec = decidePlanningPolicy({ files: 3, shared_module: true });
      expect(rec.planning).toBe('compact');
      expect(rec.context_depth).toBe('dependency');
      expect(rec.reason_codes).toContain('multiple-files');
      expect(rec.reason_codes).toContain('shared-module');
    });

    it('selects replan on repeated failures or invalidated assumptions', () => {
      const rec = decidePlanningPolicy({ repeated_failures: 2, scope_expanded: true });
      expect(rec.planning).toBe('replan');
      expect(rec.reason_codes).toContain('repeated-failure');
      expect(rec.reason_codes).toContain('scope-expanded');
    });
  });

  describe('Shell Classifier & Action Guard (evaluateAction)', () => {
    it('classifies read-only vs mutating vs destructive shell commands', () => {
      expect(classifyShellCommand('git status && ls -la').mutation).toBe('none');
      expect(classifyShellCommand('echo hi > src/out.txt').mutation).toBe('scoped');
      expect(classifyShellCommand('echo hi > src/out.txt').targetPaths).toEqual(['src/out.txt']);
      expect(classifyShellCommand('rm -rf /tmp/foo').mutation).toBe('destructive');
      expect(classifyShellCommand('git reset --hard HEAD~1').mutation).toBe('destructive');
    });

    it('denies writes in read-only modes', () => {
      const res = evaluateAction({
        action: { tool: 'write_to_file', kind: 'write', mutation: 'scoped', paths: ['src/app.ts'] },
        mode: 'review',
        allowedWriteScope: ['src'],
        forbiddenScope: [],
        readPaths: new Set(['src/app.ts']),
        failedFingerprints: new Set(),
        repoRoot: tmpDir,
      });
      expect(res.decision).toBe('deny');
      expect(res.reason_code).toBe('READ_ONLY_MODE_LOCK');
    });

    it('enforces forbidden_scope over allowed_write_scope and blocks traversal', () => {
      const forbidden = evaluateAction({
        action: { tool: 'write_to_file', kind: 'write', mutation: 'scoped', paths: ['secrets/key.txt'] },
        mode: 'implement',
        allowedWriteScope: ['.'],
        forbiddenScope: ['secrets'],
        readPaths: new Set(['secrets/key.txt']),
        failedFingerprints: new Set(),
        repoRoot: tmpDir,
      });
      expect(forbidden.decision).toBe('deny');
      expect(forbidden.reason_code).toBe('FORBIDDEN_SCOPE');

      const traversal = evaluateAction({
        action: { tool: 'write_to_file', kind: 'write', mutation: 'scoped', paths: ['src/../secrets/key.txt'] },
        mode: 'implement',
        allowedWriteScope: ['src'],
        forbiddenScope: [],
        readPaths: new Set(['secrets/key.txt']),
        failedFingerprints: new Set(),
        repoRoot: tmpDir,
      });
      expect(traversal.decision).toBe('deny');
      expect(traversal.reason_code).toBe('OUTSIDE_WRITE_SCOPE');
    });

    it('enforces read-before-write on existing files (Invariant 1)', () => {
      const ungrounded = evaluateAction({
        action: { tool: 'replace_file_content', kind: 'write', mutation: 'scoped', paths: ['src/app.ts'] },
        mode: 'implement',
        allowedWriteScope: ['src'],
        forbiddenScope: [],
        readPaths: new Set(),
        failedFingerprints: new Set(),
        repoRoot: tmpDir,
      });
      expect(ungrounded.decision).toBe('deny');
      expect(ungrounded.reason_code).toBe('UNGROUNDED_MUTATION');

      const grounded = evaluateAction({
        action: { tool: 'replace_file_content', kind: 'write', mutation: 'scoped', paths: ['src/app.ts'] },
        mode: 'implement',
        allowedWriteScope: ['src'],
        forbiddenScope: [],
        readPaths: new Set(['src/app.ts']),
        failedFingerprints: new Set(),
        repoRoot: tmpDir,
      });
      expect(grounded.decision).toBe('allow');
    });

    it('blocks duplicate failed actions until resolved (Invariant 4)', () => {
      const first = evaluateAction({
        action: { tool: 'run_command', kind: 'execute', mutation: 'none', paths: [], command: 'npm test' },
        mode: 'implement',
        allowedWriteScope: ['src'],
        forbiddenScope: [],
        readPaths: new Set(),
        failedFingerprints: new Set(),
        repoRoot: tmpDir,
      });
      expect(first.decision).toBe('allow');

      const retry = evaluateAction({
        action: { tool: 'run_command', kind: 'execute', mutation: 'none', paths: [], command: 'npm test' },
        mode: 'implement',
        allowedWriteScope: ['src'],
        forbiddenScope: [],
        readPaths: new Set(),
        failedFingerprints: new Set([first.fingerprint]),
        repoRoot: tmpDir,
      });
      expect(retry.decision).toBe('deny');
      expect(retry.reason_code).toBe('DUPLICATE_FAILED_ACTION');
    });
  });

  describe('Hash-Linked Evidence Chain & Completion Gate (GravitasStore + MCP Tools)', () => {
    it('tracks hash chain, invalidates stale validators on mutation, and passes completion gate after fresh validator', async () => {
      const contractTool = new GravitasContractTool();
      const decideTool = new GravitasDecideTool();
      const guardTool = new GravitasGuardTool();
      const evidenceTool = new GravitasEvidenceTool();
      const verifyTool = new GravitasVerifyTool();
      const ctx = { container, sessionId: 'test-session', agentId: 'test-agent' };

      // 1. Create contract
      const created = (await contractTool.validateAndExecute(
        {
          action: 'create',
          objective: 'Update app.ts and pass check',
          mode: 'implement',
          allowed_write_scope: ['src'],
          forbidden_scope: ['secrets'],
          acceptance_criteria: [
            { id: 'ac-1', description: 'Node version check passes', validator_id: 'node-check' },
          ],
          required_validators: ['node-check'],
          validators: [{ id: 'node-check', command: ['node', '-e', 'process.exit(0)'] }],
          repo_root: tmpDir,
        },
        ctx,
      )) as { success: boolean; contract: { contract_id: string } };
      expect(created.success).toBe(true);
      const contractId = created.contract.contract_id;

      // 2. Decide planning policy
      const decided = (await decideTool.validateAndExecute(
        { contract_id: contractId, signals: { files: 1, trivial: true } },
        ctx,
      )) as { success: boolean; decision: { planning: string } };
      expect(decided.success).toBe(true);
      expect(decided.decision.planning).toBe('direct');

      // 3. Guard blocks ungrounded write before read
      const blocked = (await guardTool.validateAndExecute(
        {
          contract_id: contractId,
          tool: 'replace_file_content',
          kind: 'write',
          mutation: 'scoped',
          paths: ['src/app.ts'],
        },
        ctx,
      )) as { decision: string; reason_code: string };
      expect(blocked.decision).toBe('deny');
      expect(blocked.reason_code).toBe('UNGROUNDED_MUTATION');

      // 4. Record read -> guard now allows write
      await evidenceTool.validateAndExecute(
        { action: 'record_read', contract_id: contractId, paths: ['src/app.ts'] },
        ctx,
      );
      const allowed = (await guardTool.validateAndExecute(
        {
          contract_id: contractId,
          tool: 'replace_file_content',
          kind: 'write',
          mutation: 'scoped',
          paths: ['src/app.ts'],
        },
        ctx,
      )) as { decision: string };
      expect(allowed.decision).toBe('allow');

      // 5. Run validator BEFORE mutation, then mutate -> validator becomes STALE
      await verifyTool.validateAndExecute(
        { action: 'run_validator', contract_id: contractId, validator_id: 'node-check' },
        ctx,
      );
      await evidenceTool.validateAndExecute(
        { action: 'record_mutation', contract_id: contractId, paths: ['src/app.ts'] },
        ctx,
      );

      const staleGate = (await verifyTool.validateAndExecute(
        { action: 'completion_gate', contract_id: contractId },
        ctx,
      )) as { success: boolean; receipt: { verdict: string; criteria_status: Array<{ status: string }> } };
      expect(staleGate.success).toBe(false);
      expect(staleGate.receipt.verdict).toBe('FAIL');
      expect(staleGate.receipt.criteria_status[0].status).toBe('STALE');

      // 6. Run fresh validator AFTER mutation -> completion gate PASS
      await verifyTool.validateAndExecute(
        { action: 'run_validator', contract_id: contractId, validator_id: 'node-check' },
        ctx,
      );
      const passGate = (await verifyTool.validateAndExecute(
        { action: 'completion_gate', contract_id: contractId },
        ctx,
      )) as { success: boolean; receipt: { verdict: string; chain_valid: boolean; formatted_verdict: string } };
      expect(passGate.success).toBe(true);
      expect(passGate.receipt.verdict).toBe('PASS');
      expect(passGate.receipt.chain_valid).toBe(true);
      expect(passGate.receipt.formatted_verdict).toBe('VERDICT: PASS');

      // 7. Verify chain tampering detection
      db.prepare('UPDATE gravitas_evidence SET output_excerpt = ? WHERE contract_id = ? AND seq = 1').run(
        'tampered',
        contractId,
      );
      const tampered = store.verifyChain(contractId);
      expect(tampered.valid).toBe(false);
      expect(tampered.broken_at_seq).toBe(1);
    });
  });
});
