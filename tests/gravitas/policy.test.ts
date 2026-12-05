import fs from 'fs';
import os from 'os';
import path from 'path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import {
  canonicalizePath,
  computeFileSha256,
  decidePlanningPolicy,
  evaluateAction,
  isBaselineDeniedPath,
  isBroadWriteScope,
  isPathInScope,
} from '../../src/services/gravitas/gravitas-policy';
import {
  GRAVITAS_MODES,
  READ_ONLY_MODES,
  normalizeMode,
} from '../../src/services/gravitas/gravitas-types';

describe('GRAVITAS Policy Engine', () => {
  let tmpDir: string;
  let outsideDir: string;

  beforeEach(() => {
    tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'gravitas-pol-'));
    outsideDir = fs.mkdtempSync(path.join(os.tmpdir(), 'gravitas-pol-out-'));
    fs.mkdirSync(path.join(tmpDir, 'src'), { recursive: true });
    fs.mkdirSync(path.join(tmpDir, 'secrets'), { recursive: true });
    fs.mkdirSync(path.join(tmpDir, '.git'), { recursive: true });
    fs.writeFileSync(path.join(tmpDir, 'src', 'app.ts'), 'export const x = 1;\n');
    fs.writeFileSync(path.join(tmpDir, 'secrets', 'key.txt'), 'secret\n');
    fs.writeFileSync(path.join(tmpDir, '.env'), 'SECRET=1\n');
    fs.writeFileSync(path.join(tmpDir, '.git', 'config'), '[core]\n');
  });

  afterEach(() => {
    fs.rmSync(tmpDir, { recursive: true, force: true });
    fs.rmSync(outsideDir, { recursive: true, force: true });
  });

  describe('normalizeMode (fail-closed)', () => {
    it('maps legacy aliases and falls back to answer on invalid inputs', () => {
      expect(normalizeMode('plan-only')).toBe('plan');
      expect(normalizeMode('review-only')).toBe('review');
      expect(normalizeMode('  DEBUG ')).toBe('debug');
      expect(normalizeMode('unknown-mode')).toBe('answer');
      expect(normalizeMode('')).toBe('answer');
      expect(normalizeMode(null)).toBe('answer');
      expect(normalizeMode(42)).toBe('answer');
    });
  });

  describe('Read-only lock across all 8 modes', () => {
    it.each(GRAVITAS_MODES)('enforces mode=%s write lock behavior', (mode) => {
      const appPath = path.join(tmpDir, 'src', 'app.ts');
      const hashes = new Map<string, string | null>([
        ['src/app.ts', computeFileSha256(appPath)],
      ]);
      const res = evaluateAction({
        action: { tool: 'write_to_file', kind: 'write', mutation: 'scoped', paths: ['src/app.ts'] },
        mode,
        allowedWriteScope: ['src'],
        forbiddenScope: [],
        readFileHashes: hashes,
        failedFingerprints: new Set(),
        repoRoot: tmpDir,
      });

      if (READ_ONLY_MODES.has(mode)) {
        expect(res.decision).toBe('deny');
        expect(res.reason_code).toBe('READ_ONLY_MODE_LOCK');
      } else {
        expect(res.decision).toBe('allow');
      }
    });
  });

  describe('Path hardening & baseline deny list', () => {
    it('resolves symlinks even for non-existent child paths and handles ~', () => {
      const linkDir = path.join(tmpDir, 'src', 'escape');
      fs.symlinkSync(outsideDir, linkDir);
      const resolved = canonicalizePath('src/escape/sub/new.txt', tmpDir);
      expect(resolved.startsWith(fs.realpathSync.native(outsideDir))).toBe(true);
      expect(isPathInScope('src/escape/sub/new.txt', ['src'], tmpDir)).toBe(false);

      const tildeResolved = canonicalizePath('~/some-file.txt', tmpDir);
      expect(tildeResolved.startsWith(fs.realpathSync.native(os.homedir()))).toBe(true);
    });

    it('supports case-insensitive scope comparison when enabled', () => {
      expect(isPathInScope('SRC/APP.TS', ['src'], tmpDir, true)).toBe(true);
      expect(isPathInScope('SRC/APP.TS', ['src'], tmpDir, false)).toBe(false);
    });

    it('enforces baseline deny list for .git, .env*, DBs, and Gravitas files', () => {
      for (const target of [
        '.git/config',
        '.env',
        '.env.local',
        'data/orchestration.db',
        'data/orchestration.db-wal',
        '.gravitas.json',
        '.gravitas/state.json',
      ]) {
        expect(isBaselineDeniedPath(target, tmpDir)).not.toBeNull();
        const res = evaluateAction({
          action: { tool: 'write_to_file', kind: 'write', mutation: 'scoped', paths: [target] },
          mode: 'implement',
          allowedWriteScope: ['.'],
          forbiddenScope: [],
          readFileHashes: new Map([[target, null]]),
          failedFingerprints: new Set(),
          repoRoot: tmpDir,
        });
        expect(res.decision).toBe('deny');
        expect(res.reason_code).toBe('BASELINE_DENY');
      }
    });

    it('returns force_ask for broad write scopes like "." and destructive commands', () => {
      expect(isBroadWriteScope(['.'], tmpDir)).toBe(true);
      expect(isBroadWriteScope(['src'], tmpDir)).toBe(false);

      const appPath = path.join(tmpDir, 'src', 'app.ts');
      const hashes = new Map<string, string | null>([
        ['src/app.ts', computeFileSha256(appPath)],
      ]);

      const broad = evaluateAction({
        action: { tool: 'write_to_file', kind: 'write', mutation: 'scoped', paths: ['src/app.ts'] },
        mode: 'implement',
        allowedWriteScope: ['.'],
        forbiddenScope: [],
        readFileHashes: hashes,
        failedFingerprints: new Set(),
        repoRoot: tmpDir,
      });
      expect(broad.decision).toBe('force_ask');
      expect(broad.reason_code).toBe('BROAD_WRITE_SCOPE_CONFIRMATION');

      const destructive = evaluateAction({
        action: { tool: 'run_command', kind: 'execute', mutation: 'none', paths: [], command: 'rm -rf src/tmp' },
        mode: 'implement',
        allowedWriteScope: ['src'],
        forbiddenScope: [],
        readFileHashes: hashes,
        failedFingerprints: new Set(),
        repoRoot: tmpDir,
      });
      expect(destructive.decision).toBe('force_ask');
      expect(destructive.reason_code).toBe('DESTRUCTIVE_CONFIRMATION_REQUIRED');
    });
  });

  describe('Server-verified read hash freshness (Phase 3.1)', () => {
    it('blocks writes when file changed on disk after recorded read (STALE_READ)', () => {
      const appPath = path.join(tmpDir, 'src', 'app.ts');
      const oldHash = computeFileSha256(appPath);
      const hashes = new Map<string, string | null>([['src/app.ts', oldHash]]);

      // External modification changes file hash on disk
      fs.writeFileSync(appPath, 'export const x = 2;\n');

      const stale = evaluateAction({
        action: { tool: 'replace_file_content', kind: 'write', mutation: 'scoped', paths: ['src/app.ts'] },
        mode: 'implement',
        allowedWriteScope: ['src'],
        forbiddenScope: [],
        readFileHashes: hashes,
        failedFingerprints: new Set(),
        repoRoot: tmpDir,
      });
      expect(stale.decision).toBe('deny');
      expect(stale.reason_code).toBe('STALE_READ');
    });
  });

  describe('decidePlanningPolicy', () => {
    it('selects direct, compact, deep, replan, and delegation roles deterministically', () => {
      expect(decidePlanningPolicy({ trivial: true }).planning).toBe('direct');
      expect(decidePlanningPolicy({ read_only: true }).reason_codes).toContain('read-only-or-trivial');

      const high = decidePlanningPolicy({ trivial: true, security: true, strict: true }, 'implement');
      expect(high.planning).toBe('deep');
      expect(high.verification_depth).toBe('full');
      expect(high.delegation).toBe('test-adversary');
      expect(high.mode).toBe('implement');

      const compact = decidePlanningPolicy({ files: 3, shared_module: true, dependent_files: true });
      expect(compact.planning).toBe('compact');
      expect(compact.context_depth).toBe('dependency');

      const replan = decidePlanningPolicy({
        assumptions_invalidated: true,
        scope_expanded: true,
        repeated_failures: 2,
        validator_failure: 'diagnosis-changed',
      });
      expect(replan.planning).toBe('replan');
      expect(replan.reason_codes).toEqual(
        expect.arrayContaining([
          'assumptions-invalidated',
          'scope-expanded',
          'repeated-failure',
          'validator-changed-diagnosis',
        ]),
      );

      expect(decidePlanningPolicy({ localization_uncertain: true }).delegation).toBe('investigator');
      expect(decidePlanningPolicy({ auth: true, files: 5 }).delegation).toBe('impact-auditor');
      expect(decidePlanningPolicy({ migration: true }).delegation).toBe('reviewer');
      expect(decidePlanningPolicy({ uncertainty: 'high' }).planning).toBe('deep');
      expect(decidePlanningPolicy({ uncertainty: 'medium' }).planning).toBe('compact');
      expect(decidePlanningPolicy({ independent_workstreams: 2 }).reason_codes).toContain(
        'parallel-workstreams-require-explicit-split',
      );
    });

    it('enforces forbidden_scope, outside write scope, and shell write outside scope', () => {
      const appPath = path.join(tmpDir, 'src', 'app.ts');
      const hashes = new Map<string, string | null>([['src/app.ts', computeFileSha256(appPath)]]);

      const forbidden = evaluateAction({
        action: { tool: 'write_to_file', kind: 'write', mutation: 'scoped', paths: ['secrets/key.txt'] },
        mode: 'implement',
        allowedWriteScope: ['.'],
        forbiddenScope: ['secrets'],
        readFileHashes: hashes,
        failedFingerprints: new Set(),
        repoRoot: tmpDir,
      });
      expect(forbidden.decision).toBe('deny');
      expect(forbidden.reason_code).toBe('FORBIDDEN_SCOPE');

      const outsideWrite = evaluateAction({
        action: { tool: 'write_to_file', kind: 'write', mutation: 'scoped', paths: ['other/file.ts'] },
        mode: 'implement',
        allowedWriteScope: ['src'],
        forbiddenScope: [],
        readFileHashes: hashes,
        failedFingerprints: new Set(),
        repoRoot: tmpDir,
      });
      expect(outsideWrite.decision).toBe('deny');
      expect(outsideWrite.reason_code).toBe('OUTSIDE_WRITE_SCOPE');

      const shellOutside = evaluateAction({
        action: { tool: 'run_command', kind: 'execute', mutation: 'none', paths: [], command: 'echo hi > other/out.txt' },
        mode: 'implement',
        allowedWriteScope: ['src'],
        forbiddenScope: [],
        readFileHashes: hashes,
        failedFingerprints: new Set(),
        repoRoot: tmpDir,
      });
      expect(shellOutside.decision).toBe('deny');
      expect(shellOutside.reason_code).toBe('SHELL_OUTSIDE_WRITE_SCOPE');
    });
  });
});
