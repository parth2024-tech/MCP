import crypto from 'crypto';
import fs from 'fs';
import path from 'path';
import {
  type ActionGuardResult,
  type DelegationRole,
  type MutationLevel,
  type NormalizedAction,
  type PolicyDecisionRecord,
  type PolicySignals,
  READ_ONLY_MODES,
  normalizeMode,
} from './gravitas-types';

const GENESIS_HASH = '0'.repeat(64);

export function canonicalJson(value: unknown): string {
  if (value === null || typeof value !== 'object') {
    return JSON.stringify(value);
  }
  if (Array.isArray(value)) {
    return '[' + value.map((item) => canonicalJson(item)).join(',') + ']';
  }
  const obj = value as Record<string, unknown>;
  const keys = Object.keys(obj).sort();
  return (
    '{' +
    keys
      .filter((k) => obj[k] !== undefined)
      .map((k) => JSON.stringify(k) + ':' + canonicalJson(obj[k]))
      .join(',') +
    '}'
  );
}

export function sha256Hex(value: unknown): string {
  const payload = typeof value === 'string' ? value : canonicalJson(value);
  return crypto.createHash('sha256').update(payload, 'utf8').digest('hex');
}

export function computeFileSha256(filePath: string): string | null {
  try {
    const stat = fs.statSync(filePath);
    if (!stat.isFile()) return null;
    const hash = crypto.createHash('sha256');
    const data = fs.readFileSync(filePath);
    hash.update(data);
    return hash.digest('hex');
  } catch {
    return null;
  }
}

export function actionFingerprint(tool: string, args: Record<string, unknown> = {}): string {
  return sha256Hex({ tool, input: args }).slice(0, 16);
}

export function getGenesisHash(): string {
  return GENESIS_HASH;
}

export function canonicalizePath(target: string, repoRoot: string): string {
  const resolved = path.isAbsolute(target) ? path.resolve(target) : path.resolve(repoRoot, target);
  try {
    return fs.realpathSync.native(resolved);
  } catch {
    const parent = path.dirname(resolved);
    try {
      return path.join(fs.realpathSync.native(parent), path.basename(resolved));
    } catch {
      return resolved;
    }
  }
}

export function isPathInScope(target: string, scopes: readonly string[], repoRoot: string): boolean {
  if (!target || scopes.length === 0) {
    return false;
  }
  const resolvedTarget = canonicalizePath(target, repoRoot);
  for (const scope of scopes) {
    if (!scope || typeof scope !== 'string') continue;
    // Handle wildcard glob suffix like "src/**" or "src/*"
    const cleanedScope = scope.replace(/\/\*\*?$/, '');
    if (cleanedScope === '.' || cleanedScope === '**' || cleanedScope === '*') {
      const rootCanonical = canonicalizePath('.', repoRoot);
      const rel = path.relative(rootCanonical, resolvedTarget);
      if (rel === '' || (!rel.startsWith('..') && !path.isAbsolute(rel))) {
        return true;
      }
      continue;
    }
    const resolvedScope = canonicalizePath(cleanedScope, repoRoot);
    const rel = path.relative(resolvedScope, resolvedTarget);
    if (rel === '' || (!rel.startsWith('..') && !path.isAbsolute(rel))) {
      return true;
    }
  }
  return false;
}

const READ_ONLY_SHELL_BINARIES = new Set([
  'ls',
  'cat',
  'head',
  'tail',
  'grep',
  'rg',
  'find',
  'wc',
  'stat',
  'file',
  'which',
  'pwd',
  'echo',
  'printf',
  'git',
  'node',
  'npx',
  'npm',
  'vitest',
  'tsc',
  'python',
  'python3',
  'pytest',
  'cargo',
  'go',
]);

const DESTRUCTIVE_PATTERNS: readonly RegExp[] = [
  /\brm\s+(-[a-zA-Z]*[rf][a-zA-Z]*\s+|--recursive|--force)/,
  /\bgit\s+reset\s+--hard\b/,
  /\bgit\s+clean\s+-[a-zA-Z]*f/,
  /\bgit\s+push\s+.*(--force|-f)\b/,
  /\bmkfs\b/,
  /\bdd\s+/,
  /\bDROP\s+(TABLE|DATABASE|SCHEMA)\b/i,
  /\bTRUNCATE\s+TABLE\b/i,
  />\s*\/dev\/sd[a-z]/,
];

const SHELL_WRITE_OPERATORS = /(?:^|[^0-9])(>>?|1>>?|2>>?|&>>?)\s*([^\s;&|]+)/g;

export interface ShellClassification {
  readonly mutation: MutationLevel;
  readonly targetPaths: readonly string[];
  readonly reason: string;
}

export function classifyShellCommand(command: string): ShellClassification {
  const trimmed = command.trim();
  if (!trimmed) {
    return { mutation: 'none', targetPaths: [], reason: 'empty-command' };
  }

  for (const pattern of DESTRUCTIVE_PATTERNS) {
    if (pattern.test(trimmed)) {
      return {
        mutation: 'destructive',
        targetPaths: [],
        reason: `matched-destructive-pattern:${pattern.source}`,
      };
    }
  }

  const targetPaths: string[] = [];
  let match: RegExpExecArray | null;
  const regex = new RegExp(SHELL_WRITE_OPERATORS.source, 'g');
  while ((match = regex.exec(trimmed)) !== null) {
    const target = match[2];
    if (target && !target.startsWith('/dev/null') && !target.startsWith('&')) {
      targetPaths.push(target);
    }
  }

  if (targetPaths.length > 0) {
    return { mutation: 'scoped', targetPaths, reason: 'shell-redirection' };
  }

  // Check first token
  const segments = trimmed.split(/\s*(?:&&|\|\||;|\|)\s*/);
  for (const seg of segments) {
    const tokens = seg.trim().split(/\s+/);
    const bin = path.basename(tokens[0] || '');
    if (!bin) continue;

    if (bin === 'git') {
      const sub = tokens[1] || '';
      if (['status', 'log', 'diff', 'show', 'branch', 'rev-parse', 'ls-files'].includes(sub)) {
        continue;
      }
      return { mutation: 'scoped', targetPaths: [], reason: `git-mutating:${sub}` };
    }

    if (['mv', 'cp', 'mkdir', 'touch', 'chmod', 'chown', 'tee', 'sed', 'rm'].includes(bin)) {
      return { mutation: 'scoped', targetPaths: [], reason: `mutating-binary:${bin}` };
    }

    if (!READ_ONLY_SHELL_BINARIES.has(bin)) {
      return { mutation: 'scoped', targetPaths: [], reason: `unclassified-binary:${bin}` };
    }
  }

  return { mutation: 'none', targetPaths: [], reason: 'read-only-shell' };
}

export interface EvaluateActionInput {
  readonly action: NormalizedAction;
  readonly mode: unknown;
  readonly allowedWriteScope: readonly string[];
  readonly forbiddenScope: readonly string[];
  readonly readPaths: ReadonlySet<string>;
  readonly failedFingerprints: ReadonlySet<string>;
  readonly repoRoot: string;
}

export function evaluateAction(input: EvaluateActionInput): ActionGuardResult {
  const mode = normalizeMode(input.mode);
  const { action, allowedWriteScope, forbiddenScope, readPaths, failedFingerprints, repoRoot } = input;
  const fingerprint = actionFingerprint(action.tool, {
    kind: action.kind,
    paths: action.paths,
    command: action.command,
    ...(action.args || {}),
  });

  let effectiveMutation: MutationLevel = action.mutation;
  let effectivePaths: readonly string[] = action.paths;

  if (action.kind === 'execute' && action.command) {
    const classified = classifyShellCommand(action.command);
    if (classified.mutation === 'destructive') {
      effectiveMutation = 'destructive';
    } else if (classified.mutation === 'scoped' && effectiveMutation === 'none') {
      effectiveMutation = 'scoped';
    }
    if (classified.targetPaths.length > 0 && effectivePaths.length === 0) {
      effectivePaths = classified.targetPaths;
    }
  }

  // 1. Read-only mode lock
  if (
    (action.kind === 'write' || effectiveMutation !== 'none') &&
    READ_ONLY_MODES.has(mode)
  ) {
    return {
      decision: 'deny',
      reason: `Action lock: mode=${mode} is read-only and does not permit ${action.tool}. Switch contract mode to 'implement' or 'debug' to mutate.`,
      reason_code: 'READ_ONLY_MODE_LOCK',
      fingerprint,
      mutation_level: effectiveMutation,
    };
  }

  // 2. Forbidden scope (explicit deny wins over allowedWriteScope)
  if (
    forbiddenScope.length > 0 &&
    (action.kind === 'write' || action.kind === 'execute' || action.kind === 'network')
  ) {
    const blocked = effectivePaths.filter((p) => isPathInScope(p, forbiddenScope, repoRoot));
    if (blocked.length > 0) {
      return {
        decision: 'deny',
        reason: `Forbidden scope: [${blocked.join(', ')}] is inside forbidden_scope.`,
        reason_code: 'FORBIDDEN_SCOPE',
        fingerprint,
        mutation_level: effectiveMutation,
      };
    }
  }

  // 3. Allowed write scope guard
  if (allowedWriteScope.length > 0 && action.kind === 'write') {
    const stray = effectivePaths.filter((p) => !isPathInScope(p, allowedWriteScope, repoRoot));
    if (stray.length > 0) {
      return {
        decision: 'deny',
        reason: `Scope violation: [${stray.join(', ')}] is outside allowed_write_scope [${allowedWriteScope.join(', ')}].`,
        reason_code: 'OUTSIDE_WRITE_SCOPE',
        fingerprint,
        mutation_level: effectiveMutation,
      };
    }
  }

  if (
    allowedWriteScope.length > 0 &&
    (action.kind === 'execute' || action.kind === 'network') &&
    effectivePaths.length > 0 &&
    effectiveMutation !== 'none'
  ) {
    const stray = effectivePaths.filter((p) => !isPathInScope(p, allowedWriteScope, repoRoot));
    if (stray.length > 0) {
      return {
        decision: 'deny',
        reason: `Scope violation: shell writes to [${stray.join(', ')}] outside allowed_write_scope.`,
        reason_code: 'SHELL_OUTSIDE_WRITE_SCOPE',
        fingerprint,
        mutation_level: effectiveMutation,
      };
    }
  }

  // 4. Destructive operations require explicit confirmation
  if (effectiveMutation === 'destructive') {
    return {
      decision: 'force_ask',
      reason: 'Destructive operation requires explicit user confirmation.',
      reason_code: 'DESTRUCTIVE_CONFIRMATION_REQUIRED',
      fingerprint,
      mutation_level: effectiveMutation,
    };
  }

  // 5. Ground before mutating (read-before-write for existing files)
  if (action.kind === 'write' && effectivePaths.length > 0) {
    const canonicalReads = new Set(Array.from(readPaths).map((p) => canonicalizePath(p, repoRoot)));
    for (const p of effectivePaths) {
      const resolved = canonicalizePath(p, repoRoot);
      if (fs.existsSync(resolved) && !canonicalReads.has(resolved)) {
        return {
          decision: 'deny',
          reason: `Read-before-write violation: ${p} exists on disk and has not been read in this contract session (Invariant 1).`,
          reason_code: 'UNGROUNDED_MUTATION',
          fingerprint,
          mutation_level: effectiveMutation,
        };
      }
    }
  }

  // 6. Never exact-retry a failure
  if (failedFingerprints.has(fingerprint)) {
    return {
      decision: 'deny',
      reason: `Duplicate failed action (${fingerprint}): this exact operation failed previously. Record a failure_resolution with a changed diagnosis/strategy or try a different approach (Invariant 4).`,
      reason_code: 'DUPLICATE_FAILED_ACTION',
      fingerprint,
      mutation_level: effectiveMutation,
    };
  }

  return {
    decision: 'allow',
    reason: '',
    reason_code: 'ALLOWED',
    fingerprint,
    mutation_level: effectiveMutation,
  };
}

function selectDelegation(
  signals: PolicySignals,
  highStakes: boolean,
  files: number,
): { delegation: DelegationRole; reasonCodes: string[] } {
  if (signals.localization_uncertain) {
    return { delegation: 'investigator', reasonCodes: ['localization-uncertain'] };
  }
  if (signals.strict && signals.security) {
    return { delegation: 'test-adversary', reasonCodes: ['strict-security'] };
  }
  if (highStakes && (signals.broad_fanout || files > 3)) {
    return { delegation: 'impact-auditor', reasonCodes: ['blast-radius-uncertain'] };
  }
  if (highStakes) {
    return { delegation: 'reviewer', reasonCodes: ['risky-implementation'] };
  }
  if ((signals.independent_workstreams ?? 1) > 1) {
    return { delegation: 'none', reasonCodes: ['parallel-workstreams-require-explicit-split'] };
  }
  return { delegation: 'none', reasonCodes: [] };
}

export function decidePlanningPolicy(signals: PolicySignals = {}, mode?: unknown): PolicyDecisionRecord {
  const uncertainty = signals.uncertainty ?? 'low';
  const repeated = Math.max(0, Math.floor(signals.repeated_failures ?? 0));
  const files = Math.max(1, Math.floor(signals.files ?? 1));
  const highStakes = Boolean(
    signals.destructive ||
      signals.security ||
      signals.auth ||
      signals.migration ||
      signals.broad_fanout,
  );

  const reasonCodes: string[] = [];
  let planning: PolicyDecisionRecord['planning'] = 'direct';
  let contextDepth: PolicyDecisionRecord['context_depth'] = 'target';
  let verificationDepth: PolicyDecisionRecord['verification_depth'] = 'targeted';

  if ((signals.read_only || signals.trivial) && !highStakes) {
    reasonCodes.push(signals.read_only ? 'read-only-or-trivial' : 'trivial-localized');
  } else if (
    signals.assumptions_invalidated ||
    signals.scope_expanded ||
    repeated >= 2 ||
    signals.validator_failure === 'diagnosis-changed'
  ) {
    if (signals.assumptions_invalidated) reasonCodes.push('assumptions-invalidated');
    if (signals.scope_expanded) reasonCodes.push('scope-expanded');
    if (repeated >= 2) reasonCodes.push('repeated-failure');
    if (signals.validator_failure === 'diagnosis-changed') {
      reasonCodes.push('validator-changed-diagnosis');
    }
    planning = 'replan';
    contextDepth = 'dependency';
    verificationDepth = 'impact';
  } else if (highStakes || uncertainty === 'high') {
    for (const key of ['destructive', 'security', 'auth', 'migration', 'broad_fanout'] as const) {
      if (signals[key]) reasonCodes.push(key.replace(/_/g, '-'));
    }
    if (uncertainty === 'high') reasonCodes.push('high-uncertainty');
    planning = 'deep';
    contextDepth = 'subsystem';
    verificationDepth = highStakes ? 'full' : 'impact';
  } else if (
    signals.dependent_files ||
    signals.shared_module ||
    files > 1 ||
    uncertainty === 'medium'
  ) {
    if (signals.dependent_files) reasonCodes.push('dependent-files');
    if (signals.shared_module) reasonCodes.push('shared-module');
    if (files > 1) reasonCodes.push('multiple-files');
    if (uncertainty === 'medium') reasonCodes.push('medium-uncertainty');
    planning = 'compact';
    contextDepth = 'dependency';
    verificationDepth = 'impact';
  } else {
    reasonCodes.push('single-file-low-uncertainty');
  }

  const del = selectDelegation(signals, highStakes, files);
  const mergedCodes = Array.from(new Set([...reasonCodes, ...del.reasonCodes])).sort();

  const record: PolicyDecisionRecord = {
    planning,
    context_depth: contextDepth,
    verification_depth: verificationDepth,
    delegation: del.delegation,
    reason_codes: mergedCodes,
    ...(mode !== undefined ? { mode: normalizeMode(mode) } : {}),
  };

  return record;
}
