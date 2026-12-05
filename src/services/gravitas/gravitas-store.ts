import crypto from 'crypto';
import type { BetterSqliteDb } from '../loop/loop-store';
import {
  getGenesisHash,
  sha256Hex,
} from './gravitas-policy';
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
  type Verdict,
  normalizeMode,
} from './gravitas-types';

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
  readonly validator_id?: string | null;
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
  validator_id: string | null;
  command_json: string | null;
  exit_code: number | null;
  verdict: string | null;
  output_excerpt: string | null;
  fingerprint: string | null;
  resolution_note: string | null;
  created_at: string;
}

function safeParseJson<T>(raw: string | null, fallback: T): T {
  if (!raw) return fallback;
  try {
    return JSON.parse(raw) as T;
  } catch {
    return fallback;
  }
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
    validator_id: row.validator_id,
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

  constructor(db: BetterSqliteDb) {
    this.db = db;
    this.ensureSchema();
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
        validator_id TEXT,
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
  }

  createContract(input: CreateContractInput): TaskContract {
    const contractId = input.contract_id?.trim() || `grav_${crypto.randomUUID().slice(0, 12)}`;
    const sessionId = input.session_id?.trim() || contractId;
    const mode = normalizeMode(input.mode ?? 'implement');
    const effortProfile: EffortProfile = input.effort_profile ?? 'balanced';
    const now = new Date().toISOString();

    this.db
      .prepare(
        `INSERT INTO gravitas_contracts (
          contract_id, session_id, objective, mode, effort_profile,
          allowed_write_scope_json, forbidden_scope_json,
          acceptance_criteria_json, required_validators_json, validators_json,
          repo_root, created_at, updated_at
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      )
      .run(
        contractId,
        sessionId,
        input.objective,
        mode,
        effortProfile,
        JSON.stringify(input.allowed_write_scope ?? []),
        JSON.stringify(input.forbidden_scope ?? []),
        JSON.stringify(input.acceptance_criteria ?? []),
        JSON.stringify(input.required_validators ?? []),
        JSON.stringify(input.validators ?? []),
        input.repo_root,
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
      .get(contractId) as ContractRow | undefined;
    return row ? rowToContract(row) : null;
  }

  listContracts(limit = 20): TaskContract[] {
    const rows = this.db
      .prepare('SELECT * FROM gravitas_contracts ORDER BY updated_at DESC LIMIT ?')
      .all(limit) as unknown as ContractRow[];
    return rows.map(rowToContract);
  }

  updateContractMode(contractId: string, mode: unknown): TaskContract {
    const normalized = normalizeMode(mode);
    const now = new Date().toISOString();
    const res = this.db
      .prepare('UPDATE gravitas_contracts SET mode = ?, updated_at = ? WHERE contract_id = ?')
      .run(normalized, now, contractId);
    if (res.changes === 0) {
      throw new Error(`Contract not found: ${contractId}`);
    }
    return this.getContract(contractId)!;
  }

  updateContractScope(
    contractId: string,
    allowedWriteScope: readonly string[],
    forbiddenScope?: readonly string[],
  ): TaskContract {
    const existing = this.getContract(contractId);
    if (!existing) {
      throw new Error(`Contract not found: ${contractId}`);
    }
    const now = new Date().toISOString();
    this.db
      .prepare(
        `UPDATE gravitas_contracts
         SET allowed_write_scope_json = ?, forbidden_scope_json = ?, updated_at = ?
         WHERE contract_id = ?`,
      )
      .run(
        JSON.stringify(allowedWriteScope),
        JSON.stringify(forbiddenScope ?? existing.forbidden_scope),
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
      const contract = this.getContract(input.contract_id);
      if (!contract) {
        throw new Error(`Contract not found: ${input.contract_id}`);
      }

      const last = this.db
        .prepare(
          `SELECT seq, entry_hash FROM gravitas_evidence
           WHERE contract_id = ? ORDER BY seq DESC LIMIT 1`,
        )
        .get(input.contract_id) as { seq: number; entry_hash: string } | undefined;

      const seq = last ? last.seq + 1 : 1;
      const prevHash = last ? last.entry_hash : getGenesisHash();
      const createdAt = new Date().toISOString();
      const targetPaths = [...(input.target_paths ?? [])];
      const command = input.command ? [...input.command] : null;
      const excerpt = input.output_excerpt ? input.output_excerpt.slice(0, 4000) : null;

      const payload = {
        contract_id: input.contract_id,
        seq,
        prev_hash: prevHash,
        kind: input.kind,
        target_paths: targetPaths,
        file_sha256: input.file_sha256 ?? null,
        validator_id: input.validator_id ?? null,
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
            target_paths_json, file_sha256, validator_id, command_json,
            exit_code, verdict, output_excerpt, fingerprint, resolution_note, created_at
          ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
        )
        .run(
          input.contract_id,
          seq,
          prevHash,
          entryHash,
          input.kind,
          JSON.stringify(targetPaths),
          payload.file_sha256,
          payload.validator_id,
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

    return tx();
  }

  listEvidence(contractId: string): EvidenceEntry[] {
    const rows = this.db
      .prepare('SELECT * FROM gravitas_evidence WHERE contract_id = ? ORDER BY seq ASC')
      .all(contractId) as unknown as EvidenceRow[];
    return rows.map(rowToEvidence);
  }

  verifyChain(contractId: string): { valid: boolean; head_hash: string; length: number; broken_at_seq: number | null } {
    const entries = this.listEvidence(contractId);
    let expectedPrev = getGenesisHash();
    for (let i = 0; i < entries.length; i++) {
      const e = entries[i];
      if (e.seq !== i + 1 || e.prev_hash !== expectedPrev) {
        return { valid: false, head_hash: expectedPrev, length: entries.length, broken_at_seq: e.seq };
      }
      const recomputed = sha256Hex({
        contract_id: e.contract_id,
        seq: e.seq,
        prev_hash: e.prev_hash,
        kind: e.kind,
        target_paths: e.target_paths,
        file_sha256: e.file_sha256,
        validator_id: e.validator_id,
        command: e.command,
        exit_code: e.exit_code,
        verdict: e.verdict,
        output_excerpt: e.output_excerpt,
        fingerprint: e.fingerprint,
        resolution_note: e.resolution_note,
        created_at: e.created_at,
      });
      if (recomputed !== e.entry_hash) {
        return { valid: false, head_hash: expectedPrev, length: entries.length, broken_at_seq: e.seq };
      }
      expectedPrev = e.entry_hash;
    }
    return { valid: true, head_hash: expectedPrev, length: entries.length, broken_at_seq: null };
  }

  getReadPaths(contractId: string): Set<string> {
    const entries = this.listEvidence(contractId);
    const reads = new Set<string>();
    for (const e of entries) {
      if (e.kind === 'read') {
        for (const p of e.target_paths) {
          reads.add(p);
        }
      }
    }
    return reads;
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

    const criteriaStatus: CriterionStatus[] = contract.acceptance_criteria.map((c) => {
      const latest = latestValidatorById.get(c.validator_id);
      if (!latest) {
        return {
          id: c.id,
          description: c.description,
          validator_id: c.validator_id,
          status: 'MISSING',
          evidence_seq: null,
        };
      }
      if (latest.seq < lastMutationSeq) {
        return {
          id: c.id,
          description: c.description,
          validator_id: c.validator_id,
          status: 'STALE',
          evidence_seq: latest.seq,
        };
      }
      return {
        id: c.id,
        description: c.description,
        validator_id: c.validator_id,
        status: latest.verdict === 'PASS' ? 'PASS' : 'FAIL',
        evidence_seq: latest.seq,
      };
    });

    const missingValidators: string[] = [];
    for (const reqId of contract.required_validators) {
      const latest = latestValidatorById.get(reqId);
      if (!latest || latest.seq < lastMutationSeq || latest.verdict !== 'PASS') {
        missingValidators.push(reqId);
      }
    }

    const unresolvedFailures = Array.from(this.getActiveFailedFingerprints(contractId));

    const reasons: string[] = [];
    if (!chain.valid) {
      reasons.push(`evidence chain broken at seq=${chain.broken_at_seq}`);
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
    const reason = verdict === 'PASS' ? 'All criteria and validators have fresh PASS evidence.' : reasons.join('; ');

    return {
      contract_id: contractId,
      verdict,
      formatted_verdict: verdict === 'PASS' ? 'VERDICT: PASS' : `VERDICT: FAIL -- ${reason}`,
      reason,
      chain_valid: chain.valid,
      chain_head_hash: chain.head_hash,
      last_mutation_seq: lastMutationSeq,
      criteria_status: criteriaStatus,
      missing_validators: missingValidators,
      unresolved_failures: unresolvedFailures,
      generated_at: new Date().toISOString(),
    };
  }
}
