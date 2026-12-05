import { execFileSync } from 'child_process';
import fs from 'fs';
import os from 'os';
import path from 'path';
import Database from 'better-sqlite3';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { GravitasStore } from '../../src/services/gravitas/gravitas-store';
import { computeWorkspaceFingerprint } from '../../src/services/gravitas/workspace-fingerprint';
import type { BetterSqliteDb } from '../../src/services/loop/loop-store';

describe('GRAVITAS Store Hardening & Evidence Integrity', () => {
  let tmpDir: string;
  let db: Database.Database;
  let anchorPath: string;
  let store: GravitasStore;

  beforeEach(() => {
    tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'gravitas-store-'));
    fs.mkdirSync(path.join(tmpDir, 'src'), { recursive: true });
    fs.writeFileSync(path.join(tmpDir, 'src', 'index.ts'), 'export const v = 1;\n');

    db = new Database(':memory:');
    anchorPath = path.join(tmpDir, 'external-anchors.jsonl');
    store = new GravitasStore(db as unknown as BetterSqliteDb, { anchorLogPath: anchorPath });
  });

  afterEach(() => {
    db.close();
    fs.rmSync(tmpDir, { recursive: true, force: true });
  });

  it('uses contract_hash as genesis link for seq=1', () => {
    const c = store.createContract({
      objective: 'Verify genesis link',
      allowed_write_scope: ['src'],
      repo_root: tmpDir,
    });
    const e1 = store.appendEvidence({
      contract_id: c.contract_id,
      kind: 'read',
      target_paths: ['src/index.ts'],
    });
    expect(e1.seq).toBe(1);
    expect(e1.prev_hash).toBe(c.contract_hash);
    expect(store.verifyChain(c.contract_id).valid).toBe(true);
  });

  it('freezes contracts after creation unless userApproved is true', () => {
    const c = store.createContract({
      objective: 'Frozen contract',
      mode: 'review',
      allowed_write_scope: ['src'],
      repo_root: tmpDir,
    });
    expect(c.frozen).toBe(true);

    expect(() => store.updateContractMode(c.contract_id, 'implement')).toThrow(/CONTRACT_FROZEN/);
    expect(() => store.updateContractScope(c.contract_id, ['.'])).toThrow(/CONTRACT_FROZEN/);

    const approvedMode = store.updateContractMode(c.contract_id, 'implement', {
      userApproved: true,
    });
    expect(approvedMode.mode).toBe('implement');

    const approvedScope = store.updateContractScope(c.contract_id, ['src', 'tests'], undefined, {
      userApproved: true,
    });
    expect(approvedScope.allowed_write_scope).toEqual(['src', 'tests']);
  });

  it('detects tampering three ways: edit row, delete last row (truncation), and reorder rows', () => {
    const c = store.createContract({
      objective: 'Tamper test',
      allowed_write_scope: ['src'],
      repo_root: tmpDir,
    });
    store.appendEvidence({ contract_id: c.contract_id, kind: 'read', target_paths: ['src/a.ts'] });
    store.appendEvidence({ contract_id: c.contract_id, kind: 'read', target_paths: ['src/b.ts'] });
    store.appendEvidence({ contract_id: c.contract_id, kind: 'read', target_paths: ['src/c.ts'] });
    expect(store.verifyChain(c.contract_id).valid).toBe(true);

    // 1. Edit a row
    db.prepare('UPDATE gravitas_evidence SET output_excerpt = ? WHERE contract_id = ? AND seq = 2').run(
      'tampered',
      c.contract_id,
    );
    expect(store.verifyChain(c.contract_id).valid).toBe(false);
    expect(store.verifyChain(c.contract_id).reason).toBe('entry-hash-tampered');

    // Restore via fresh contract for test 2 & 3
    const c2 = store.createContract({
      objective: 'Delete & reorder test',
      allowed_write_scope: ['src'],
      repo_root: tmpDir,
    });
    store.appendEvidence({ contract_id: c2.contract_id, kind: 'read', target_paths: ['src/a.ts'] });
    store.appendEvidence({ contract_id: c2.contract_id, kind: 'read', target_paths: ['src/b.ts'] });

    // 2. Delete last row (truncation)
    db.prepare('DELETE FROM gravitas_evidence WHERE contract_id = ? AND seq = 2').run(c2.contract_id);
    const afterDelete = store.verifyChain(c2.contract_id);
    expect(afterDelete.valid).toBe(false);
    expect(afterDelete.anchor_valid).toBe(false);

    // 3. Reorder rows
    const c3 = store.createContract({
      objective: 'Reorder test',
      allowed_write_scope: ['src'],
      repo_root: tmpDir,
    });
    store.appendEvidence({ contract_id: c3.contract_id, kind: 'read', target_paths: ['src/a.ts'] });
    store.appendEvidence({ contract_id: c3.contract_id, kind: 'read', target_paths: ['src/b.ts'] });
    // Swap seq=1 and seq=2
    db.prepare('UPDATE gravitas_evidence SET seq = 99 WHERE contract_id = ? AND seq = 1').run(c3.contract_id);
    db.prepare('UPDATE gravitas_evidence SET seq = 1 WHERE contract_id = ? AND seq = 2').run(c3.contract_id);
    db.prepare('UPDATE gravitas_evidence SET seq = 2 WHERE contract_id = ? AND seq = 99').run(c3.contract_id);
    const afterReorder = store.verifyChain(c3.contract_id);
    expect(afterReorder.valid).toBe(false);
  });

  it('invalidates validator via workspace_fingerprint even when record_mutation is never called', () => {
    const c = store.createContract({
      objective: 'Unrecorded mutation staleness',
      allowed_write_scope: ['src'],
      acceptance_criteria: [{ id: 'ac1', description: 'passes', validator_id: 'v1' }],
      required_validators: ['v1'],
      repo_root: tmpDir,
    });
    store.appendEvidence({
      contract_id: c.contract_id,
      kind: 'validator',
      validator_id: 'v1',
      verdict: 'PASS',
      exit_code: 0,
    });
    expect(store.evaluateCompletionGate(c.contract_id).verdict).toBe('PASS');

    // Mutate file silently without calling record_mutation
    fs.writeFileSync(path.join(tmpDir, 'src', 'index.ts'), 'export const v = 2;\n');
    const gate = store.evaluateCompletionGate(c.contract_id);
    expect(gate.verdict).toBe('FAIL');
    expect(gate.criteria_status[0].status).toBe('STALE');
  });

  it('tracks git-repo workspace fingerprints (tracked diff + untracked files) and store utility methods', () => {
    execFileSync('git', ['init'], { cwd: tmpDir });
    execFileSync('git', ['config', 'user.email', 'test@example.com'], { cwd: tmpDir });
    execFileSync('git', ['config', 'user.name', 'Test'], { cwd: tmpDir });
    execFileSync('git', ['add', '.'], { cwd: tmpDir });
    execFileSync('git', ['commit', '-m', 'init'], { cwd: tmpDir });

    const fp1 = computeWorkspaceFingerprint(tmpDir, ['src']);
    fs.writeFileSync(path.join(tmpDir, 'src', 'untracked.ts'), 'export const u = 1;\n');
    const fp2 = computeWorkspaceFingerprint(tmpDir, ['src']);
    expect(fp2).not.toBe(fp1);

    fs.writeFileSync(path.join(tmpDir, 'src', 'index.ts'), 'export const v = 99;\n');
    const fp3 = computeWorkspaceFingerprint(tmpDir, ['src']);
    expect(fp3).not.toBe(fp2);

    const c = store.createContract({
      objective: 'List and read paths check',
      allowed_write_scope: ['src'],
      repo_root: tmpDir,
    });
    expect(store.getAnchorLogPath()).toBe(anchorPath);
    expect(store.listContracts(10).some((item) => item.contract_id === c.contract_id)).toBe(true);
    store.appendEvidence({ contract_id: c.contract_id, kind: 'read', target_paths: ['src/index.ts'] });
    expect(store.getReadPaths(c.contract_id).has('src/index.ts')).toBe(true);
    expect(store.verifyChain('missing-id').valid).toBe(false);
    expect(() => store.evaluateCompletionGate('missing-id')).toThrow(/Contract not found/);
  });
});
