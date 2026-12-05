"use strict";
var __importDefault = (this && this.__importDefault) || function (mod) {
    return (mod && mod.__esModule) ? mod : { "default": mod };
};
Object.defineProperty(exports, "__esModule", { value: true });
exports.GravitasStore = void 0;
exports.loadRepoGravitasConfig = loadRepoGravitasConfig;
const crypto_1 = __importDefault(require("crypto"));
const fs_1 = __importDefault(require("fs"));
const os_1 = __importDefault(require("os"));
const path_1 = __importDefault(require("path"));
const gravitas_policy_1 = require("./gravitas-policy");
const gravitas_types_1 = require("./gravitas-types");
const workspace_fingerprint_1 = require("./workspace-fingerprint");
const { getAseHome } = require('../../utils/ase-home');
function loadRepoGravitasConfig(repoRoot) {
    const cfgPath = path_1.default.join(repoRoot, '.gravitas.json');
    if (!fs_1.default.existsSync(cfgPath)) {
        return {};
    }
    try {
        const raw = JSON.parse(fs_1.default.readFileSync(cfgPath, 'utf8'));
        return raw && typeof raw === 'object' ? raw : {};
    }
    catch {
        return {};
    }
}
function safeParseJson(raw, fallback) {
    if (!raw)
        return fallback;
    try {
        return JSON.parse(raw);
    }
    catch {
        return fallback;
    }
}
function computeContractHash(fields) {
    return (0, gravitas_policy_1.sha256Hex)(fields);
}
function rowToContract(row) {
    return {
        contract_id: row.contract_id,
        session_id: row.session_id,
        objective: row.objective,
        mode: (0, gravitas_types_1.normalizeMode)(row.mode),
        effort_profile: row.effort_profile || 'balanced',
        allowed_write_scope: safeParseJson(row.allowed_write_scope_json, []),
        forbidden_scope: safeParseJson(row.forbidden_scope_json, []),
        acceptance_criteria: safeParseJson(row.acceptance_criteria_json, []),
        required_validators: safeParseJson(row.required_validators_json, []),
        validators: safeParseJson(row.validators_json, []),
        repo_root: row.repo_root,
        contract_hash: row.contract_hash,
        frozen: row.frozen !== 0,
        created_at: row.created_at,
        updated_at: row.updated_at,
    };
}
function rowToEvidence(row) {
    return {
        id: row.id,
        contract_id: row.contract_id,
        seq: row.seq,
        prev_hash: row.prev_hash,
        entry_hash: row.entry_hash,
        kind: row.kind,
        target_paths: safeParseJson(row.target_paths_json, []),
        file_sha256: row.file_sha256,
        workspace_fingerprint: row.workspace_fingerprint,
        validator_id: row.validator_id,
        validator_authority: row.validator_authority ?? null,
        command: row.command_json ? safeParseJson(row.command_json, []) : null,
        exit_code: row.exit_code,
        verdict: row.verdict ?? null,
        output_excerpt: row.output_excerpt,
        fingerprint: row.fingerprint,
        resolution_note: row.resolution_note,
        created_at: row.created_at,
    };
}
class GravitasStore {
    db;
    anchorLogPath;
    constructor(db, options = {}) {
        this.db = db;
        if (options.anchorLogPath) {
            this.anchorLogPath = options.anchorLogPath;
        }
        else {
            const dbName = db.name;
            if (!dbName || dbName === ':memory:') {
                this.anchorLogPath = path_1.default.join(os_1.default.tmpdir(), `gravitas-anchors-${process.pid}-${crypto_1.default.randomUUID().slice(0, 8)}.jsonl`);
            }
            else {
                this.anchorLogPath = path_1.default.join(getAseHome(), 'gravitas-anchors.jsonl');
            }
        }
        this.ensureSchema();
    }
    getAnchorLogPath() {
        return this.anchorLogPath;
    }
    ensureSchema() {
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
    ensureColumn(table, column, definition) {
        const cols = this.db.prepare(`PRAGMA table_info(${table})`).all();
        if (!cols.some((c) => c.name === column)) {
            this.db.exec(`ALTER TABLE ${table} ADD COLUMN ${column} ${definition}`);
        }
    }
    appendAnchor(record) {
        fs_1.default.mkdirSync(path_1.default.dirname(this.anchorLogPath), { recursive: true });
        fs_1.default.appendFileSync(this.anchorLogPath, JSON.stringify(record) + '\n', 'utf8');
    }
    readLatestAnchor(contractId) {
        if (!fs_1.default.existsSync(this.anchorLogPath)) {
            return null;
        }
        const content = fs_1.default.readFileSync(this.anchorLogPath, 'utf8');
        let latest = null;
        for (const line of content.split('\n')) {
            const trimmed = line.trim();
            if (!trimmed)
                continue;
            try {
                const parsed = JSON.parse(trimmed);
                if (parsed.contract_id === contractId) {
                    latest = parsed;
                }
            }
            catch {
                // Malformed line cannot silently validate; ignore or fail
            }
        }
        return latest;
    }
    resolveDeclaredValidators(repoRoot, validators) {
        const repoConfig = loadRepoGravitasConfig(repoRoot);
        const repoValidators = repoConfig.validators ?? [];
        return validators.map((v) => {
            const matchesRepo = repoValidators.find((rv) => rv.id === v.id &&
                JSON.stringify(rv.command) === JSON.stringify(v.command));
            if (matchesRepo) {
                return { ...v, authority: 'repo-config' };
            }
            return { ...v, authority: v.authority ?? 'agent-defined' };
        });
    }
    createContract(input) {
        const contractId = input.contract_id?.trim() || `grav_${crypto_1.default.randomUUID().slice(0, 12)}`;
        const sessionId = input.session_id?.trim() || contractId;
        const mode = (0, gravitas_types_1.normalizeMode)(input.mode ?? 'implement');
        const effortProfile = input.effort_profile ?? 'balanced';
        const allowedWriteScope = [...(input.allowed_write_scope ?? [])];
        const forbiddenScope = [...(input.forbidden_scope ?? [])];
        const acceptanceCriteria = [...(input.acceptance_criteria ?? [])];
        const requiredValidators = [...(input.required_validators ?? [])];
        const validators = this.resolveDeclaredValidators(input.repo_root, input.validators ?? []);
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
            .prepare(`INSERT INTO gravitas_contracts (
          contract_id, session_id, objective, mode, effort_profile,
          allowed_write_scope_json, forbidden_scope_json,
          acceptance_criteria_json, required_validators_json, validators_json,
          repo_root, contract_hash, genesis_hash, frozen, created_at, updated_at
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 1, ?, ?)`)
            .run(contractId, sessionId, input.objective, mode, effortProfile, JSON.stringify(allowedWriteScope), JSON.stringify(forbiddenScope), JSON.stringify(acceptanceCriteria), JSON.stringify(requiredValidators), JSON.stringify(validators), input.repo_root, contractHash, contractHash, now, now);
        const created = this.getContract(contractId);
        if (!created) {
            throw new Error(`Failed to persist contract ${contractId}`);
        }
        return created;
    }
    getContract(contractId) {
        const row = this.db
            .prepare('SELECT * FROM gravitas_contracts WHERE contract_id = ?')
            .get(contractId);
        return row ? rowToContract(row) : null;
    }
    getContractRow(contractId) {
        const row = this.db
            .prepare('SELECT * FROM gravitas_contracts WHERE contract_id = ?')
            .get(contractId);
        return row ?? null;
    }
    listContracts(limit = 20) {
        const rows = this.db
            .prepare('SELECT * FROM gravitas_contracts ORDER BY updated_at DESC LIMIT ?')
            .all(limit);
        return rows.map(rowToContract);
    }
    updateContractMode(contractId, mode, options = {}) {
        const row = this.getContractRow(contractId);
        if (!row) {
            throw new Error(`Contract not found: ${contractId}`);
        }
        if (row.frozen !== 0 && !options.userApproved) {
            throw new Error(`CONTRACT_FROZEN: contract ${contractId} is frozen. Create a new contract or pass user_approved=true.`);
        }
        const existing = rowToContract(row);
        const normalized = (0, gravitas_types_1.normalizeMode)(mode);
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
            .prepare('UPDATE gravitas_contracts SET mode = ?, contract_hash = ?, updated_at = ? WHERE contract_id = ?')
            .run(normalized, updatedHash, now, contractId);
        return this.getContract(contractId);
    }
    updateContractScope(contractId, allowedWriteScope, forbiddenScope, options = {}) {
        const row = this.getContractRow(contractId);
        if (!row) {
            throw new Error(`Contract not found: ${contractId}`);
        }
        if (row.frozen !== 0 && !options.userApproved) {
            throw new Error(`CONTRACT_FROZEN: contract ${contractId} is frozen. Create a new contract or pass user_approved=true.`);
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
            .prepare(`UPDATE gravitas_contracts
         SET allowed_write_scope_json = ?, forbidden_scope_json = ?, contract_hash = ?, updated_at = ?
         WHERE contract_id = ?`)
            .run(JSON.stringify(allowedWriteScope), JSON.stringify(nextForbidden), updatedHash, now, contractId);
        return this.getContract(contractId);
    }
    recordPolicyDecision(signals, decision, contractId) {
        this.db
            .prepare(`INSERT INTO gravitas_policy_decisions (contract_id, signals_json, decision_json, created_at)
         VALUES (?, ?, ?, ?)`)
            .run(contractId ?? null, JSON.stringify(signals), JSON.stringify(decision), new Date().toISOString());
    }
    appendEvidence(input) {
        const tx = this.db.transaction(() => {
            const contractRow = this.getContractRow(input.contract_id);
            if (!contractRow) {
                throw new Error(`Contract not found: ${input.contract_id}`);
            }
            const last = this.db
                .prepare(`SELECT seq, entry_hash FROM gravitas_evidence
           WHERE contract_id = ? ORDER BY seq DESC LIMIT 1`)
                .get(input.contract_id);
            const seq = last ? last.seq + 1 : 1;
            const prevHash = last ? last.entry_hash : contractRow.genesis_hash;
            const createdAt = new Date().toISOString();
            const targetPaths = [...(input.target_paths ?? [])];
            const command = input.command ? [...input.command] : null;
            const excerpt = input.output_excerpt ? input.output_excerpt.slice(0, 4000) : null;
            const allowedScope = safeParseJson(contractRow.allowed_write_scope_json, []);
            const workspaceFp = input.workspace_fingerprint !== undefined
                ? input.workspace_fingerprint
                : input.kind === 'validator'
                    ? (0, workspace_fingerprint_1.computeWorkspaceFingerprint)(contractRow.repo_root, allowedScope)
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
            const entryHash = (0, gravitas_policy_1.sha256Hex)(payload);
            this.db
                .prepare(`INSERT INTO gravitas_evidence (
            contract_id, seq, prev_hash, entry_hash, kind,
            target_paths_json, file_sha256, workspace_fingerprint,
            validator_id, validator_authority, command_json,
            exit_code, verdict, output_excerpt, fingerprint, resolution_note, created_at
          ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`)
                .run(input.contract_id, seq, prevHash, entryHash, input.kind, JSON.stringify(targetPaths), payload.file_sha256, payload.workspace_fingerprint, payload.validator_id, payload.validator_authority, command ? JSON.stringify(command) : null, payload.exit_code, payload.verdict, excerpt, payload.fingerprint, payload.resolution_note, createdAt);
            const row = this.db
                .prepare('SELECT * FROM gravitas_evidence WHERE contract_id = ? AND seq = ?')
                .get(input.contract_id, seq);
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
    listEvidence(contractId) {
        const rows = this.db
            .prepare('SELECT * FROM gravitas_evidence WHERE contract_id = ? ORDER BY seq ASC')
            .all(contractId);
        return rows.map(rowToEvidence);
    }
    verifyChain(contractId) {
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
            const recomputed = (0, gravitas_policy_1.sha256Hex)({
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
        let anchorReason;
        if (entries.length === 0) {
            if (latestAnchor !== null) {
                anchorValid = false;
                anchorReason = `table truncated: anchor expected ${latestAnchor.row_count} rows`;
            }
        }
        else if (!latestAnchor) {
            anchorValid = false;
            anchorReason = 'missing external anchor log entry';
        }
        else if (latestAnchor.row_count !== entries.length ||
            latestAnchor.head_hash !== expectedPrev) {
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
    getReadFileHashes(contractId) {
        const entries = this.listEvidence(contractId);
        const reads = new Map();
        for (const e of entries) {
            if (e.kind === 'read') {
                for (const p of e.target_paths) {
                    reads.set(p, e.file_sha256);
                }
            }
        }
        return reads;
    }
    getReadPaths(contractId) {
        return new Set(this.getReadFileHashes(contractId).keys());
    }
    getActiveFailedFingerprints(contractId) {
        const entries = this.listEvidence(contractId);
        const active = new Set();
        for (const e of entries) {
            if (!e.fingerprint)
                continue;
            if (e.kind === 'failure') {
                active.add(e.fingerprint);
            }
            else if (e.kind === 'failure_resolution') {
                active.delete(e.fingerprint);
            }
        }
        return active;
    }
    evaluateCompletionGate(contractId) {
        const contract = this.getContract(contractId);
        if (!contract) {
            throw new Error(`Contract not found: ${contractId}`);
        }
        const chain = this.verifyChain(contractId);
        const entries = this.listEvidence(contractId);
        const currentWorkspaceFp = (0, workspace_fingerprint_1.computeWorkspaceFingerprint)(contract.repo_root, contract.allowed_write_scope);
        let lastMutationSeq = 0;
        const latestValidatorById = new Map();
        for (const e of entries) {
            if (e.kind === 'mutation' && e.seq > lastMutationSeq) {
                lastMutationSeq = e.seq;
            }
            if (e.kind === 'validator' && e.validator_id) {
                latestValidatorById.set(e.validator_id, e);
            }
        }
        const isValidatorStale = (entry) => {
            if (entry.seq < lastMutationSeq)
                return true;
            if (entry.workspace_fingerprint !== null && entry.workspace_fingerprint !== currentWorkspaceFp) {
                return true;
            }
            return false;
        };
        let hasAgentDefinedValidators = false;
        const criteriaStatus = contract.acceptance_criteria.map((c) => {
            const latest = latestValidatorById.get(c.validator_id);
            const declared = contract.validators.find((v) => v.id === c.validator_id);
            const authority = latest?.validator_authority ?? declared?.authority ?? 'agent-defined';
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
        const missingValidators = [];
        for (const reqId of contract.required_validators) {
            const latest = latestValidatorById.get(reqId);
            const declared = contract.validators.find((v) => v.id === reqId);
            const authority = latest?.validator_authority ?? declared?.authority ?? 'agent-defined';
            if (authority === 'agent-defined') {
                hasAgentDefinedValidators = true;
            }
            if (!latest || isValidatorStale(latest) || latest.verdict !== 'PASS') {
                missingValidators.push(reqId);
            }
        }
        const unresolvedFailures = Array.from(this.getActiveFailedFingerprints(contractId));
        const reasons = [];
        if (!chain.valid) {
            reasons.push(`evidence chain invalid (${chain.reason ?? `broken at seq=${chain.broken_at_seq}`})`);
        }
        const badCriteria = criteriaStatus.filter((c) => c.status !== 'PASS');
        if (badCriteria.length > 0) {
            reasons.push(`criteria not passing: ${badCriteria.map((c) => `${c.id}(${c.status})`).join(', ')}`);
        }
        if (missingValidators.length > 0) {
            reasons.push(`required validators missing/stale/failing: ${missingValidators.join(', ')}`);
        }
        if (unresolvedFailures.length > 0) {
            reasons.push(`unresolved failures: ${unresolvedFailures.join(', ')}`);
        }
        const verdict = reasons.length === 0 ? 'PASS' : 'FAIL';
        const baseReason = verdict === 'PASS'
            ? 'All criteria and validators have fresh PASS evidence.'
            : reasons.join('; ');
        const authorityNote = hasAgentDefinedValidators ? ' [agent-defined validators]' : '';
        const formattedVerdict = verdict === 'PASS'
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
exports.GravitasStore = GravitasStore;
