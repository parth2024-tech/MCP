import crypto from 'crypto';
import fs from 'fs';
import os from 'os';
import path from 'path';
import type { BetterSqliteDb } from '../loop/loop-store';
import { sha256Hex } from './gravitas-policy';
import {
  type AcceptanceCriterion,
  type CompletionReceipt,
  type ContractValidator,
  type CriterionStatus,
  type EffortProfile,
  type EvidenceEntry,
  type EvidenceKind,
  type GravitasMode,
  type PolicyDecisionRecord,
  type PolicySignals,
  type TaskContract,
  type ValidatorAuthority,
  type Verdict,
  normalizeMode,
} from './gravitas-types';
import { computeWorkspaceFingerprint } from './workspace-fingerprint';

const { getAseHome } = require('../../utils/ase-home') as { getAseHome: () => string };

export interface GravitasStoreOptions {
  readonly anchorLogPath?: string;
}

export interface CreateContractInput {
  readonly contract_id?: string;
  readonly session_id?: string;
  readonly objective: string;
  readonly mode?: GravitasMode;
  readonly effort_profile?: EffortProfile;
  readonly allowed_write_scope?: readonly string[];
  readonly forbidden_scope?: readonly string[];
  readonly acceptance_criteria?: readonly AcceptanceCriterion[];
  readonly required_validators?: readonly string[];
  readonly validators?: readonly ContractValidator[];
  readonly repo_root: string;
}

export interface AppendEvidenceInput {
  readonly contract_id: string;
  readonly kind: EvidenceKind;
  readonly target_paths?: readonly string[];
  readonly file_sha256?: string | null;
  readonly workspace_fingerprint?: string | null;
  readonly validator_id?: string | null;
  readonly validator_authority?: ValidatorAuthority | null;
  readonly command?: readonly string[] | null;
  readonly exit_code?: number | null;
  readonly verdict?: Verdict | null;
  readonly output_excerpt?: string | null;
  readonly fingerprint?: string | null;
  readonly resolution_note?: string | null;
}

interface ContractRow {
  contract_id: string;
  session_id: string;
  objective: string;
  mode: string;
  effort_profile: string;
  allowed_write_scope_json: string;
  forbidden_scope_json: string;
  acceptance_criteria_json: string;
  required_validators_json: string;
  validators_json: string;
  repo_root: string;
  contract_hash: string;
  genesis_hash: string;
  frozen: number;
  created_at: string;
  updated_at: string;
}

interface EvidenceRow {
  id: number;
  contract_id: string;
  seq: number;
  prev_hash: string;
  entry_hash: string;
  kind: string;
  target_paths_json: string;
  file_sha256: string | null;
  workspace_fingerprint: string | null;
  validator_id: string | null;
  validator_authority: string | null;
  command_json: string | null;
  exit_code: number | null;
  verdict: string | null;
  output_excerpt: string | null;
  fingerprint: string | null;
  resolution_note: string | null;
  created_at: string;
}

interface AnchorRecord {
  readonly contract_id: string;
  readonly seq: number;
  readonly head_hash: string;
  readonly row_count: number;
  readonly timestamp: string;
}

export interface RepoGravitasConfig {
  readonly validators?: readonly ContractValidator[];
}

export function loadRepoGravitasConfig(repoRoot: string): RepoGravitasConfig {
  const cfgPath = path.join(repoRoot, '.gravitas.json');
  if (!fs.existsSync(cfgPath)) {
    return {};
  }
  try {
    const raw = JSON.parse(fs.readFileSync(cfgPath, 'utf8')) as RepoGravitasConfig;
    return raw && typeof raw === 'object' ? raw : {};
  } catch {
    return {};
  }
}

function safeParseJson<T>(raw: string | null, fallback: T): T {
  if (!raw) return fallback;
  try {
    return JSON.parse(raw) as T;
  } catch {
    return fallback;
  }
}

function computeContractHash(fields: {
  contract_id: string;
  session_id: string;
  objective: string;
  mode: GravitasMode;
  effort_profile: EffortProfile;
  allowed_write_scope: readonly string[];
  forbidden_scope: readonly string[];
  acceptance_criteria: readonly AcceptanceCriterion[];
  required_validators: readonly string[];
  validators: readonly ContractValidator[];
  repo_root: string;
}): string {
  return sha256Hex(fields);
}

function rowToContract(row: ContractRow): TaskContract {
  return {
    contract_id: row.contract_id,
    session_id: row.session_id,
    objective: row.objective,
    mode: normalizeMode(row.mode),
    effort_profile: (row.effort_profile as EffortProfile) || 'balanced',
    allowed_write_scope: safeParseJson<string[]>(row.allowed_write_scope_json, []),
    forbidden_scope: safeParseJson<string[]>(row.forbidden_scope_json, []),
    acceptance_criteria: safeParseJson<AcceptanceCriterion[]>(row.acceptance_criteria_json, []),
    required_validators: safeParseJson<string[]>(row.required_validators_json, []),
    validators: safeParseJson<ContractValidator[]>(row.validators_json, []),
    repo_root: row.repo_root,
    contract_hash: row.contract_hash,
    frozen: row.frozen !== 0,
    created_at: row.created_at,
    updated_at: row.updated_at,
  };
}

function rowToEvidence(row: EvidenceRow): EvidenceEntry {
  return {
    id: row.id,
    contract_id: row.contract_id,
    seq: row.seq,
    prev_hash: row.prev_hash,
    entry_hash: row.entry_hash,
    kind: row.kind as EvidenceKind,
    target_paths: safeParseJson<string[]>(row.target_paths_json, []),
    file_sha256: row.file_sha256,
    workspace_fingerprint: row.workspace_fingerprint,
    validator_id: row.validator_id,
    validator_authority: (row.validator_authority as ValidatorAuthority | null) ?? null,
    command: row.command_json ? safeParseJson<string[]>(row.command_json, []) : null,
    exit_code: row.exit_code,
    verdict: (row.verdict as Verdict | null) ?? null,
    output_excerpt: row.output_excerpt,
    fingerprint: row.fingerprint,
    resolution_note: row.resolution_note,
    created_at: row.created_at,
  };
}

export class GravitasStore {
  private readonly db: BetterSqliteDb;
  private readonly anchorLogPath: string;

  constructor(db: BetterSqliteDb, options: GravitasStoreOptions = {}) {
    this.db = db;
    if (options.anchorLogPath) {
      this.anchorLogPath = options.anchorLogPath;
    } else {
      const dbName = (db as unknown as { name?: string }).name;
      if (!dbName || dbName === ':memory:') {
        this.anchorLogPath = path.join(
          os.tmpdir(),
          `gravitas-anchors-${process.pid}-${crypto.randomUUID().slice(0, 8)}.jsonl`,
        );
      } else {
        this.anchorLogPath = path.join(getAseHome(), 'gravitas-anchors.jsonl');
      }
    }
    this.ensureSchema();
  }

  getAnchorLogPath(): string {
    return this.anchorLogPath;
  }

  private ensureSchema(): void {
    this.db.exec(`
      CREATE TABLE IF NOT EXISTS gravitas_contracts (
        contract_id TEXT PRIMARY KEY,
        session_id TEXT NOT NULL,
        objective TEXT NOT NULL,
        mode TEXT NOT NULL,
        effort_profile TEXT NOT NULL,
        allowed_write_scope_json TEXT NOT NULL,
        forbidden_scope_json TEXT NOT NULL,
        acceptance_criteria_json TEXT NOT NULL,
        required_validators_json TEXT NOT NULL,
        validators_json TEXT NOT NULL,
        repo_root TEXT NOT NULL,
        contract_hash TEXT NOT NULL DEFAULT '',
        genesis_hash TEXT NOT NULL DEFAULT '',
        frozen INTEGER NOT NULL DEFAULT 1,
        created_at TEXT NOT NULL,
        updated_at TEXT NOT NULL
      );

      CREATE INDEX IF NOT EXISTS idx_gravitas_contracts_session
        ON gravitas_contracts(session_id, updated_at DESC);

      CREATE TABLE IF NOT EXISTS gravitas_evidence (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        contract_id TEXT NOT NULL,
        seq INTEGER NOT NULL,
        prev_hash TEXT NOT NULL,
        entry_hash TEXT NOT NULL,
        kind TEXT NOT NULL,
        target_paths_json TEXT NOT NULL,
        file_sha256 TEXT,
        workspace_fingerprint TEXT,
        validator_id TEXT,
        validator_authority TEXT,
        command_json TEXT,
        exit_code INTEGER,
        verdict TEXT,
        output_excerpt TEXT,
        fingerprint TEXT,
        resolution_note TEXT,
        created_at TEXT NOT NULL,
        UNIQUE(contract_id, seq)
      );

      CREATE INDEX IF NOT EXISTS idx_gravitas_evidence_contract_seq
        ON gravitas_evidence(contract_id, seq ASC);

      CREATE TABLE IF NOT EXISTS gravitas_policy_decisions (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        contract_id TEXT,
        signals_json TEXT NOT NULL,
        decision_json TEXT NOT NULL,
        created_at TEXT NOT NULL
      );
    `);

    // Idempotent column migrations for pre-existing tables
    this.ensureColumn('gravitas_contracts', 'contract_hash', "TEXT NOT NULL DEFAULT ''");
    this.ensureColumn('gravitas_contracts', 'genesis_hash', "TEXT NOT NULL DEFAULT ''");
    this.ensureColumn('gravitas_contracts', 'frozen', 'INTEGER NOT NULL DEFAULT 1');
    this.ensureColumn('gravitas_evidence', 'workspace_fingerprint', 'TEXT');
    this.ensureColumn('gravitas_evidence', 'validator_authority', 'TEXT');
  }

  private ensureColumn(table: string, column: string, definition: string): void {
    const cols = this.db.prepare(`PRAGMA table_info(${table})`).all() as Array<{ name: string }>;
    if (!cols.some((c) => c.name === column)) {
      this.db.exec(`ALTER TABLE ${table} ADD COLUMN ${column} ${definition}`);
    }
  }

  private appendAnchor(record: AnchorRecord): void {
    fs.mkdirSync(path.dirname(this.anchorLogPath), { recursive: true });
    fs.appendFileSync(this.anchorLogPath, JSON.stringify(record) + '\n', 'utf8');
  }

  private readLatestAnchor(contractId: string): AnchorRecord | null {
    if (!fs.existsSync(this.anchorLogPath)) {
      return null;
    }
    const content = fs.readFileSync(this.anchorLogPath, 'utf8');
    let latest: AnchorRecord | null = null;
    for (const line of content.split('\n')) {
      const trimmed = line.trim();
      if (!trimmed) continue;
      try {
        const parsed = JSON.parse(trimmed) as AnchorRecord;
        if (parsed.contract_id === contractId) {
          latest = parsed;
        }
      } catch {
        // Malformed line cannot silently validate; ignore or fail
      }
    }
    return latest;
  }

  private resolveDeclaredValidators(
    repoRoot: string,
    validators: readonly ContractValidator[],
  ): ContractValidator[] {
    const repoConfig = loadRepoGravitasConfig(repoRoot);
    const repoValidators = repoConfig.validators ?? [];

    return validators.map((v) => {
      const matchesRepo = repoValidators.find(
        (rv) =>
          rv.id === v.id &&
          JSON.stringify(rv.command) === JSON.stringify(v.command),
      );
      if (matchesRepo) {
        return { ...v, authority: 'repo-config' };
      }
      return { ...v, authority: v.authority ?? 'agent-defined' };
    });
  }

  createContract(input: CreateContractInput): TaskContract {
    const contractId = input.contract_id?.trim() || `grav_${crypto.randomUUID().slice(0, 12)}`;
    const sessionId = input.session_id?.trim() || contractId;
    const mode = normalizeMode(input.mode ?? 'implement');
    const effortProfile: EffortProfile = input.effort_profile ?? 'balanced';
    const allowedWriteScope = [...(input.allowed_write_scope ?? [])];
    const forbiddenScope = [...(input.forbidden_scope ?? [])];
    const acceptanceCriteria = [...(input.acceptance_criteria ?? [])];
    const requiredValidators = [...(input.required_validators ?? [])];
    const validators = this.resolveDeclaredValidators(
      input.repo_root,
      input.validators ?? [],
    );

    const contractHash = computeContractHash({
      contract_id: contractId,
      session_id: sessionId,
      objective: input.objective,
      mode,
      effort_profile: effortProfile,
      allowed_write_scope: allowedWriteScope,
      forbidden_scope: forbiddenScope,
      acceptance_criteria: acceptanceCriteria,
      required_validators: requiredValidators,
      validators,
      repo_root: input.repo_root,
    });

    const now = new Date().toISOString();

    this.db
      .prepare(
        `INSERT INTO gravitas_contracts (
          contract_id, session_id, objective, mode, effort_profile,
          allowed_write_scope_json, forbidden_scope_json,
          acceptance_criteria_json, required_validators_json, validators_json,
          repo_root, contract_hash, genesis_hash, frozen, created_at, updated_at
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 1, ?, ?)`,
      )
      .run(
        contractId,
        sessionId,
        input.objective,
        mode,
        effortProfile,
        JSON.stringify(allowedWriteScope),
        JSON.stringify(forbiddenScope),
        JSON.stringify(acceptanceCriteria),
        JSON.stringify(requiredValidators),
        JSON.stringify(validators),
        input.repo_root,
        contractHash,
        contractHash,
        now,
        now,
      );

    const created = this.getContract(contractId);
    if (!created) {
      throw new Error(`Failed to persist contract ${contractId}`);
    }
    return created;
  }

  getContract(contractId: string): TaskContract | null {
    const row = this.db
      .prepare('SELECT * FROM gravitas_contracts WHERE contract_id = ?')
      .get(contractId) as unknown as ContractRow | undefined;
    return row ? rowToContract(row) : null;
  }

  private getContractRow(contractId: string): ContractRow | null {
    const row = this.db
      .prepare('SELECT * FROM gravitas_contracts WHERE contract_id = ?')
      .get(contractId) as unknown as ContractRow | undefined;
    return row ?? null;
  }

  listContracts(limit = 20): TaskContract[] {
    const rows = this.db
      .prepare('SELECT * FROM gravitas_contracts ORDER BY updated_at DESC LIMIT ?')
      .all(limit) as unknown as ContractRow[];
    return rows.map(rowToContract);
  }

  updateContractMode(
    contractId: string,
    mode: unknown,
    options: { userApproved?: boolean } = {},
  ): TaskContract {
    const row = this.getContractRow(contractId);
    if (!row) {
      throw new Error(`Contract not found: ${contractId}`);
    }
    if (row.frozen !== 0 && !options.userApproved) {
      throw new Error(
        `CONTRACT_FROZEN: contract ${contractId} is frozen. Create a new contract or pass user_approved=true.`,
      );
    }

    const existing = rowToContract(row);
    const normalized = normalizeMode(mode);
    const updatedHash = computeContractHash({
      contract_id: existing.contract_id,
      session_id: existing.session_id,
      objective: existing.objective,
      mode: normalized,
      effort_profile: existing.effort_profile,
      allowed_write_scope: existing.allowed_write_scope,
      forbidden_scope: existing.forbidden_scope,
      acceptance_criteria: existing.acceptance_criteria,
      required_validators: existing.required_validators,
      validators: existing.validators,
      repo_root: existing.repo_root,
    });
    const now = new Date().toISOString();
    this.db
      .prepare(
        'UPDATE gravitas_contracts SET mode = ?, contract_hash = ?, updated_at = ? WHERE contract_id = ?',
      )
      .run(normalized, updatedHash, now, contractId);
    return this.getContract(contractId)!;
  }

  updateContractScope(
    contractId: string,
    allowedWriteScope: readonly string[],
    forbiddenScope?: readonly string[],
    options: { userApproved?: boolean } = {},
  ): TaskContract {
    const row = this.getContractRow(contractId);
    if (!row) {
      throw new Error(`Contract not found: ${contractId}`);
    }
    if (row.frozen !== 0 && !options.userApproved) {
      throw new Error(
        `CONTRACT_FROZEN: contract ${contractId} is frozen. Create a new contract or pass user_approved=true.`,
      );
    }

    const existing = rowToContract(row);
    const nextForbidden = forbiddenScope ?? existing.forbidden_scope;
    const updatedHash = computeContractHash({
      contract_id: existing.contract_id,
      session_id: existing.session_id,
      objective: existing.objective,
      mode: existing.mode,
      effort_profile: existing.effort_profile,
      allowed_write_scope: allowedWriteScope,
      forbidden_scope: nextForbidden,
      acceptance_criteria: existing.acceptance_criteria,
      required_validators: existing.required_validators,
      validators: existing.validators,
      repo_root: existing.repo_root,
    });
    const now = new Date().toISOString();
    this.db
      .prepare(
        `UPDATE gravitas_contracts
         SET allowed_write_scope_json = ?, forbidden_scope_json = ?, contract_hash = ?, updated_at = ?
         WHERE contract_id = ?`,
      )
      .run(
        JSON.stringify(allowedWriteScope),
        JSON.stringify(nextForbidden),
        updatedHash,
        now,
        contractId,
      );
    return this.getContract(contractId)!;
  }

  recordPolicyDecision(
    signals: PolicySignals,
    decision: PolicyDecisionRecord,
    contractId?: string,
  ): void {
    this.db
      .prepare(
        `INSERT INTO gravitas_policy_decisions (contract_id, signals_json, decision_json, created_at)
         VALUES (?, ?, ?, ?)`,
      )
      .run(
        contractId ?? null,
        JSON.stringify(signals),
        JSON.stringify(decision),
        new Date().toISOString(),
      );
  }

  appendEvidence(input: AppendEvidenceInput): EvidenceEntry {
    const tx = this.db.transaction(() => {
      const contractRow = this.getContractRow(input.contract_id);
      if (!contractRow) {
        throw new Error(`Contract not found: ${input.contract_id}`);
      }

      const last = this.db
        .prepare(
          `SELECT seq, entry_hash FROM gravitas_evidence
           WHERE contract_id = ? ORDER BY seq DESC LIMIT 1`,
        )
        .get(input.contract_id) as { seq: number; entry_hash: string } | undefined;

      const seq = last ? last.seq + 1 : 1;
      const prevHash = last ? last.entry_hash : contractRow.genesis_hash;
      const createdAt = new Date().toISOString();
      const targetPaths = [...(input.target_paths ?? [])];
      const command = input.command ? [...input.command] : null;
      const excerpt = input.output_excerpt ? input.output_excerpt.slice(0, 4000) : null;
      const allowedScope = safeParseJson<string[]>(contractRow.allowed_write_scope_json, []);
      const workspaceFp =
        input.workspace_fingerprint !== undefined
          ? input.workspace_fingerprint
          : input.kind === 'validator'
            ? computeWorkspaceFingerprint(contractRow.repo_root, allowedScope)
            : null;

      const payload = {
        contract_id: input.contract_id,
        seq,
        prev_hash: prevHash,
        kind: input.kind,
        target_paths: targetPaths,
        file_sha256: input.file_sha256 ?? null,
        workspace_fingerprint: workspaceFp,
        validator_id: input.validator_id ?? null,
        validator_authority: input.validator_authority ?? null,
        command,
        exit_code: input.exit_code ?? null,
        verdict: input.verdict ?? null,
        output_excerpt: excerpt,
        fingerprint: input.fingerprint ?? null,
        resolution_note: input.resolution_note ?? null,
        created_at: createdAt,
      };
      const entryHash = sha256Hex(payload);

      this.db
        .prepare(
          `INSERT INTO gravitas_evidence (
            contract_id, seq, prev_hash, entry_hash, kind,
            target_paths_json, file_sha256, workspace_fingerprint,
            validator_id, validator_authority, command_json,
            exit_code, verdict, output_excerpt, fingerprint, resolution_note, created_at
          ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
        )
        .run(
          input.contract_id,
          seq,
          prevHash,
          entryHash,
          input.kind,
          JSON.stringify(targetPaths),
          payload.file_sha256,
          payload.workspace_fingerprint,
          payload.validator_id,
          payload.validator_authority,
          command ? JSON.stringify(command) : null,
          payload.exit_code,
          payload.verdict,
          excerpt,
          payload.fingerprint,
          payload.resolution_note,
          createdAt,
        );

      const row = this.db
        .prepare('SELECT * FROM gravitas_evidence WHERE contract_id = ? AND seq = ?')
        .get(input.contract_id, seq) as unknown as EvidenceRow;
      return rowToEvidence(row);
    });

    const entry = tx();
    this.appendAnchor({
      contract_id: input.contract_id,
      seq: entry.seq,
      head_hash: entry.entry_hash,
      row_count: entry.seq,
      timestamp: entry.created_at,
    });
    return entry;
  }

  listEvidence(contractId: string): EvidenceEntry[] {
    const rows = this.db
      .prepare('SELECT * FROM gravitas_evidence WHERE contract_id = ? ORDER BY seq ASC')
      .all(contractId) as unknown as EvidenceRow[];
    return rows.map(rowToEvidence);
  }

  verifyChain(contractId: string): {
    valid: boolean;
    anchor_valid: boolean;
    head_hash: string;
    length: number;
    broken_at_seq: number | null;
    reason?: string;
  } {
    const contractRow = this.getContractRow(contractId);
    if (!contractRow) {
      return {
        valid: false,
        anchor_valid: false,
        head_hash: '',
        length: 0,
        broken_at_seq: null,
        reason: 'contract-not-found',
      };
    }

    const entries = this.listEvidence(contractId);
    let expectedPrev = contractRow.genesis_hash;
    for (let i = 0; i < entries.length; i++) {
      const e = entries[i];
      if (e.seq !== i + 1 || e.prev_hash !== expectedPrev) {
        return {
          valid: false,
          anchor_valid: false,
          head_hash: expectedPrev,
          length: entries.length,
          broken_at_seq: e.seq,
          reason: 'sequence-or-prev-hash-mismatch',
        };
      }
      const recomputed = sha256Hex({
        contract_id: e.contract_id,
        seq: e.seq,
        prev_hash: e.prev_hash,
        kind: e.kind,
        target_paths: e.target_paths,
        file_sha256: e.file_sha256,
        workspace_fingerprint: e.workspace_fingerprint,
        validator_id: e.validator_id,
        validator_authority: e.validator_authority,
        command: e.command,
        exit_code: e.exit_code,
        verdict: e.verdict,
        output_excerpt: e.output_excerpt,
        fingerprint: e.fingerprint,
        resolution_note: e.resolution_note,
        created_at: e.created_at,
      });
      if (recomputed !== e.entry_hash) {
        return {
          valid: false,
          anchor_valid: false,
          head_hash: expectedPrev,
          length: entries.length,
          broken_at_seq: e.seq,
          reason: 'entry-hash-tampered',
        };
      }
      expectedPrev = e.entry_hash;
    }

    const latestAnchor = this.readLatestAnchor(contractId);
    let anchorValid = true;
    let anchorReason: string | undefined;

    if (entries.length === 0) {
      if (latestAnchor !== null) {
        anchorValid = false;
        anchorReason = `table truncated: anchor expected ${latestAnchor.row_count} rows`;
      }
    } else if (!latestAnchor) {
      anchorValid = false;
      anchorReason = 'missing external anchor log entry';
    } else if (
      latestAnchor.row_count !== entries.length ||
      latestAnchor.head_hash !== expectedPrev
    ) {
      anchorValid = false;
      anchorReason = `anchor mismatch: expected rows=${latestAnchor.row_count} head=${latestAnchor.head_hash.slice(0, 12)}, got rows=${entries.length} head=${expectedPrev.slice(0, 12)}`;
    }

    return {
      valid: anchorValid,
      anchor_valid: anchorValid,
      head_hash: expectedPrev,
      length: entries.length,
      broken_at_seq: anchorValid ? null : entries.length,
      ...(anchorReason ? { reason: anchorReason } : {}),
    };
  }

  getReadFileHashes(contractId: string): Map<string, string | null> {
    const entries = this.listEvidence(contractId);
    const reads = new Map<string, string | null>();
    for (const e of entries) {
      if (e.kind === 'read') {
        for (const p of e.target_paths) {
          reads.set(p, e.file_sha256);
        }
      }
    }
    return reads;
  }

  getReadPaths(contractId: string): Set<string> {
    return new Set(this.getReadFileHashes(contractId).keys());
  }

  getActiveFailedFingerprints(contractId: string): Set<string> {
    const entries = this.listEvidence(contractId);
    const active = new Set<string>();
    for (const e of entries) {
      if (!e.fingerprint) continue;
      if (e.kind === 'failure') {
        active.add(e.fingerprint);
      } else if (e.kind === 'failure_resolution') {
        active.delete(e.fingerprint);
      }
    }
    return active;
  }

  evaluateCompletionGate(contractId: string): CompletionReceipt {
    const contract = this.getContract(contractId);
    if (!contract) {
      throw new Error(`Contract not found: ${contractId}`);
    }

    const chain = this.verifyChain(contractId);
    const entries = this.listEvidence(contractId);
    const currentWorkspaceFp = computeWorkspaceFingerprint(
      contract.repo_root,
      contract.allowed_write_scope,
    );

    let lastMutationSeq = 0;
    const latestValidatorById = new Map<string, EvidenceEntry>();

    for (const e of entries) {
      if (e.kind === 'mutation' && e.seq > lastMutationSeq) {
        lastMutationSeq = e.seq;
      }
      if (e.kind === 'validator' && e.validator_id) {
        latestValidatorById.set(e.validator_id, e);
      }
    }

    const isValidatorStale = (entry: EvidenceEntry): boolean => {
      if (entry.seq < lastMutationSeq) return true;
      if (entry.workspace_fingerprint !== null && entry.workspace_fingerprint !== currentWorkspaceFp) {
        return true;
      }
      return false;
    };

    let hasAgentDefinedValidators = false;

    const criteriaStatus: CriterionStatus[] = contract.acceptance_criteria.map((c) => {
      const latest = latestValidatorById.get(c.validator_id);
      const declared = contract.validators.find((v) => v.id === c.validator_id);
      const authority: ValidatorAuthority =
        latest?.validator_authority ?? declared?.authority ?? 'agent-defined';
      if (authority === 'agent-defined') {
        hasAgentDefinedValidators = true;
      }

      if (!latest) {
        return {
          id: c.id,
          description: c.description,
          validator_id: c.validator_id,
          authority,
          status: 'MISSING',
          evidence_seq: null,
        };
      }
      if (isValidatorStale(latest)) {
        return {
          id: c.id,
          description: c.description,
          validator_id: c.validator_id,
          authority,
          status: 'STALE',
          evidence_seq: latest.seq,
        };
      }
      return {
        id: c.id,
        description: c.description,
        validator_id: c.validator_id,
        authority,
        status: latest.verdict === 'PASS' ? 'PASS' : 'FAIL',
        evidence_seq: latest.seq,
      };
    });

    const missingValidators: string[] = [];
    for (const reqId of contract.required_validators) {
      const latest = latestValidatorById.get(reqId);
      const declared = contract.validators.find((v) => v.id === reqId);
      const authority: ValidatorAuthority =
        latest?.validator_authority ?? declared?.authority ?? 'agent-defined';
      if (authority === 'agent-defined') {
        hasAgentDefinedValidators = true;
      }
      if (!latest || isValidatorStale(latest) || latest.verdict !== 'PASS') {
        missingValidators.push(reqId);
      }
    }

    const unresolvedFailures = Array.from(this.getActiveFailedFingerprints(contractId));

    const reasons: string[] = [];
    if (!chain.valid) {
      reasons.push(
        `evidence chain invalid (${chain.reason ?? `broken at seq=${chain.broken_at_seq}`})`,
      );
    }
    const badCriteria = criteriaStatus.filter((c) => c.status !== 'PASS');
    if (badCriteria.length > 0) {
      reasons.push(
        `criteria not passing: ${badCriteria.map((c) => `${c.id}(${c.status})`).join(', ')}`,
      );
    }
    if (missingValidators.length > 0) {
      reasons.push(`required validators missing/stale/failing: ${missingValidators.join(', ')}`);
    }
    if (unresolvedFailures.length > 0) {
      reasons.push(`unresolved failures: ${unresolvedFailures.join(', ')}`);
    }

    const verdict: Verdict = reasons.length === 0 ? 'PASS' : 'FAIL';
    const baseReason =
      verdict === 'PASS'
        ? 'All criteria and validators have fresh PASS evidence.'
        : reasons.join('; ');
    const authorityNote = hasAgentDefinedValidators ? ' [agent-defined validators]' : '';
    const formattedVerdict =
      verdict === 'PASS'
        ? `VERDICT: PASS${authorityNote}`
        : `VERDICT: FAIL${authorityNote} -- ${baseReason}`;

    return {
      contract_id: contractId,
      contract_hash: contract.contract_hash,
      verdict,
      formatted_verdict: formattedVerdict,
      reason: baseReason,
      chain_valid: chain.valid,
      chain_head_hash: chain.head_hash,
      chain_row_count: chain.length,
      anchor_valid: chain.anchor_valid,
      last_mutation_seq: lastMutationSeq,
      workspace_fingerprint: currentWorkspaceFp,
      has_agent_defined_validators: hasAgentDefinedValidators,
      criteria_status: criteriaStatus,
      missing_validators: missingValidators,
      unresolved_failures: unresolvedFailures,
      generated_at: new Date().toISOString(),
    };
  }
}
