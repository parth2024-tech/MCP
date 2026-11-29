import {
  LOOP_STATES,
  TERMINAL_LOOP_STATES,
  type LoopCheckpointRecord,
  type LoopFailureLedgerRecord,
  type LoopProfileId,
  type LoopRunRecord,
  type LoopState,
  type LoopStatus,
  type NormalizedAdmissionContract,
  type ProgressVector,
} from './loop-types';

export interface SqliteRunResult {
  readonly changes: number;
  readonly lastInsertRowid: number | bigint;
}

export interface SqliteStatement<TParams extends unknown[] = unknown[], TRow = Record<string, unknown>> {
  run(...params: TParams): SqliteRunResult;
  get(...params: TParams): TRow | undefined;
  all(...params: TParams): TRow[];
}

export interface BetterSqliteDb {
  readonly name?: string;
  pragma(source: string, options?: { simple?: boolean }): unknown;
  exec(source: string): void;
  prepare<TParams extends unknown[] = unknown[], TRow = Record<string, unknown>>(
    source: string
  ): SqliteStatement<TParams, TRow>;
  transaction<TArgs extends unknown[], TResult>(fn: (...args: TArgs) => TResult): (...args: TArgs) => TResult;
}

const LOOP_SCHEMA_VERSION = 1;

export const ALLOWED_FSM_TRANSITIONS: Readonly<Record<LoopState, ReadonlySet<LoopState>>> = {
  ADMIT: new Set(['ISOLATE_WORKTREE', 'ESCALATE_HUMAN', 'ABORT_ROLLBACK']),
  ISOLATE_WORKTREE: new Set(['GROUND_CONTEXT', 'ESCALATE_HUMAN', 'ABORT_ROLLBACK']),
  GROUND_CONTEXT: new Set(['PLAN', 'ESCALATE_HUMAN', 'ABORT_ROLLBACK']),
  PLAN: new Set(['MUTATE', 'CONVERGED', 'ESCALATE_HUMAN', 'ABORT_ROLLBACK']),
  MUTATE: new Set(['VERIFY_MACHINE', 'PLAN', 'ESCALATE_HUMAN', 'ABORT_ROLLBACK']),
  VERIFY_MACHINE: new Set(['REVIEW_INDEPENDENT', 'PLAN', 'MUTATE', 'ESCALATE_HUMAN', 'ABORT_ROLLBACK']),
  REVIEW_INDEPENDENT: new Set(['CONVERGED', 'PLAN', 'MUTATE', 'ESCALATE_HUMAN', 'ABORT_ROLLBACK']),
  CONVERGED: new Set(),
  ESCALATE_HUMAN: new Set(),
  ABORT_ROLLBACK: new Set(),
};

export function statusForLoopState(state: LoopState): LoopStatus {
  switch (state) {
    case 'CONVERGED':
      return 'converged';
    case 'ESCALATE_HUMAN':
      return 'escalated';
    case 'ABORT_ROLLBACK':
      return 'aborted';
    default:
      return 'running';
  }
}

interface RawLoopRunRow {
  run_id: string;
  profile: LoopProfileId;
  goal: string;
  contract_json: string;
  state: LoopState;
  status: LoopStatus;
  worktree_path: string | null;
  branch_name: string | null;
  base_sha: string | null;
  best_tree_sha: string | null;
  current_tree_sha: string | null;
  iteration: number;
  max_iterations: number;
  deadline_at: number;
  token_budget: number;
  tokens_used: number;
  web_calls_cap: number;
  web_calls_used: number;
  termination_reason: string | null;
  dlq_id: number | null;
  created_at: number;
  updated_at: number;
}

interface RawCheckpointRow {
  run_id: string;
  iteration: number;
  seq: number;
  from_state: LoopState;
  to_state: LoopState;
  tree_sha: string | null;
  progress_vector_json: string | null;
  error_fingerprint: string | null;
  tokens_delta: number;
  created_at: number;
}

interface RawFailureRow {
  run_id: string;
  iteration: number;
  hypothesis: string;
  error_signature: string;
  ruled_out_reason: string;
  tree_sha: string | null;
  reverted: number;
  created_at: number;
}

function mapRunRow(row: RawLoopRunRow): LoopRunRecord {
  return {
    runId: row.run_id,
    profile: row.profile,
    goal: row.goal,
    contractJson: row.contract_json,
    state: row.state,
    status: row.status,
    worktreePath: row.worktree_path,
    branchName: row.branch_name,
    baseSha: row.base_sha,
    bestTreeSha: row.best_tree_sha,
    currentTreeSha: row.current_tree_sha,
    iteration: row.iteration,
    maxIterations: row.max_iterations,
    deadlineAt: row.deadline_at,
    tokenBudget: row.token_budget,
    tokensUsed: row.tokens_used,
    webCallsCap: row.web_calls_cap,
    webCallsUsed: row.web_calls_used,
    terminationReason: row.termination_reason,
    dlqId: row.dlq_id,
    createdAt: row.created_at,
    updatedAt: row.updated_at,
  };
}

function mapCheckpointRow(row: RawCheckpointRow): LoopCheckpointRecord {
  return {
    runId: row.run_id,
    iteration: row.iteration,
    seq: row.seq,
    fromState: row.from_state,
    toState: row.to_state,
    treeSha: row.tree_sha,
    progressVectorJson: row.progress_vector_json,
    errorFingerprint: row.error_fingerprint,
    tokensDelta: row.tokens_delta,
    createdAt: row.created_at,
  };
}

function mapFailureRow(row: RawFailureRow): LoopFailureLedgerRecord {
  return {
    runId: row.run_id,
    iteration: row.iteration,
    hypothesis: row.hypothesis,
    errorSignature: row.error_signature,
    ruledOutReason: row.ruled_out_reason,
    treeSha: row.tree_sha,
    reverted: row.reverted === 1,
    createdAt: row.created_at,
  };
}

export interface CreateRunInput {
  readonly runId: string;
  readonly contract: NormalizedAdmissionContract;
  readonly nowMs?: number;
}

export interface TransitionStateInput {
  readonly runId: string;
  readonly toState: LoopState;
  readonly iteration?: number;
  readonly worktreePath?: string | null;
  readonly branchName?: string | null;
  readonly baseSha?: string | null;
  readonly bestTreeSha?: string | null;
  readonly currentTreeSha?: string | null;
  readonly treeSha?: string | null;
  readonly progressVector?: ProgressVector | null;
  readonly errorFingerprint?: string | null;
  readonly tokensDelta?: number;
  readonly webCallsDelta?: number;
  readonly terminationReason?: string | null;
  readonly dlqId?: number | null;
  readonly nowMs?: number;
  /** Recovery bypass allows jumping from crashed intermediate state straight to terminal or PLAN. */
  readonly recoveryTransition?: boolean;
}

export class LoopStore {
  private readonly db: BetterSqliteDb;

  constructor(dbHandle?: BetterSqliteDb) {
    if (dbHandle) {
      this.db = dbHandle;
    } else {
      // eslint-disable-next-line @typescript-eslint/no-require-imports
      const OrchestrationDB = require('../orchestration-db') as {
        getInstance: () => { getDB: () => BetterSqliteDb };
      };
      this.db = OrchestrationDB.getInstance().getDB();
    }

    this.ensurePragmasAndSchema();
  }

  get rawDb(): BetterSqliteDb {
    return this.db;
  }

  private ensurePragmasAndSchema(): void {
    this.db.pragma('busy_timeout = 5000');
    this.db.pragma('foreign_keys = ON');
    if (this.db.name && this.db.name !== ':memory:') {
      this.db.pragma('journal_mode = WAL');
      this.db.pragma('synchronous = NORMAL');
    }

    this.db.exec(`
      CREATE TABLE IF NOT EXISTS loop_schema_migrations (
        version    INTEGER PRIMARY KEY,
        applied_at INTEGER NOT NULL
      );
    `);

    const applied = this.db
      .prepare<[], { v: number | null }>('SELECT MAX(version) AS v FROM loop_schema_migrations')
      .get();
    const currentVersion = applied?.v ?? 0;

    if (currentVersion < LOOP_SCHEMA_VERSION) {
      const statesSql = LOOP_STATES.map((s) => `'${s}'`).join(',');
      const migrateTx = this.db.transaction(() => {
        this.db.exec(`
          CREATE TABLE IF NOT EXISTS loop_runs (
            run_id             TEXT PRIMARY KEY,
            profile            TEXT NOT NULL CHECK(profile IN ('code-fix','refactor','eval-regression')),
            goal               TEXT NOT NULL,
            contract_json      TEXT NOT NULL,
            state              TEXT NOT NULL CHECK(state IN (${statesSql})),
            status             TEXT NOT NULL CHECK(status IN ('running','converged','escalated','aborted')),
            worktree_path      TEXT,
            branch_name        TEXT,
            base_sha           TEXT,
            best_tree_sha      TEXT,
            current_tree_sha   TEXT,
            iteration          INTEGER NOT NULL DEFAULT 0 CHECK(iteration >= 0),
            max_iterations     INTEGER NOT NULL CHECK(max_iterations BETWEEN 1 AND 8),
            deadline_at        INTEGER NOT NULL,
            token_budget       INTEGER NOT NULL CHECK(token_budget > 0),
            tokens_used        INTEGER NOT NULL DEFAULT 0 CHECK(tokens_used >= 0),
            web_calls_cap      INTEGER NOT NULL CHECK(web_calls_cap >= 0),
            web_calls_used     INTEGER NOT NULL DEFAULT 0 CHECK(web_calls_used >= 0),
            termination_reason TEXT,
            dlq_id             INTEGER,
            created_at         INTEGER NOT NULL,
            updated_at         INTEGER NOT NULL,
            CHECK (
              (status = 'running'   AND state NOT IN ('CONVERGED','ESCALATE_HUMAN','ABORT_ROLLBACK')) OR
              (status = 'converged' AND state = 'CONVERGED') OR
              (status = 'escalated' AND state = 'ESCALATE_HUMAN') OR
              (status = 'aborted'   AND state = 'ABORT_ROLLBACK')
            )
          );

          CREATE INDEX IF NOT EXISTS idx_loop_runs_status ON loop_runs(status);

          CREATE TABLE IF NOT EXISTS loop_checkpoints (
            run_id               TEXT NOT NULL REFERENCES loop_runs(run_id) ON DELETE CASCADE,
            iteration            INTEGER NOT NULL CHECK(iteration >= 0),
            seq                  INTEGER NOT NULL CHECK(seq >= 0),
            from_state           TEXT NOT NULL CHECK(from_state IN (${statesSql})),
            to_state             TEXT NOT NULL CHECK(to_state IN (${statesSql})),
            tree_sha             TEXT,
            progress_vector_json TEXT,
            error_fingerprint    TEXT,
            tokens_delta         INTEGER NOT NULL DEFAULT 0 CHECK(tokens_delta >= 0),
            created_at           INTEGER NOT NULL,
            PRIMARY KEY (run_id, iteration, seq)
          );

          CREATE TABLE IF NOT EXISTS loop_failure_ledger (
            run_id            TEXT NOT NULL REFERENCES loop_runs(run_id) ON DELETE CASCADE,
            iteration         INTEGER NOT NULL CHECK(iteration >= 0),
            hypothesis        TEXT NOT NULL,
            error_signature   TEXT NOT NULL,
            ruled_out_reason  TEXT NOT NULL,
            tree_sha          TEXT,
            reverted          INTEGER NOT NULL CHECK(reverted IN (0, 1)),
            created_at        INTEGER NOT NULL,
            PRIMARY KEY (run_id, iteration)
          );
        `);

        this.db
          .prepare('INSERT OR REPLACE INTO loop_schema_migrations (version, applied_at) VALUES (?, ?)')
          .run(LOOP_SCHEMA_VERSION, Date.now());
      });
      migrateTx();
    }
  }

  createRun(input: CreateRunInput): LoopRunRecord {
    const now = input.nowMs ?? Date.now();
    const deadlineAt = now + input.contract.deadlineMs;
    const contractJson = JSON.stringify(input.contract);

    const tx = this.db.transaction(() => {
      this.db
        .prepare(
          `INSERT INTO loop_runs (
            run_id, profile, goal, contract_json, state, status,
            worktree_path, branch_name, base_sha, best_tree_sha, current_tree_sha,
            iteration, max_iterations, deadline_at, token_budget, tokens_used,
            web_calls_cap, web_calls_used, termination_reason, dlq_id,
            created_at, updated_at
          ) VALUES (
            ?, ?, ?, ?, 'ADMIT', 'running',
            NULL, NULL, NULL, NULL, NULL,
            0, ?, ?, ?, 0,
            ?, 0, NULL, NULL,
            ?, ?
          )`
        )
        .run(
          input.runId,
          input.contract.profile,
          input.contract.goal,
          contractJson,
          input.contract.maxIterations,
          deadlineAt,
          input.contract.tokenBudget,
          input.contract.webCallsCap,
          now,
          now
        );

      this.db
        .prepare(
          `INSERT INTO loop_checkpoints (
            run_id, iteration, seq, from_state, to_state,
            tree_sha, progress_vector_json, error_fingerprint, tokens_delta, created_at
          ) VALUES (?, 0, 0, 'ADMIT', 'ADMIT', NULL, NULL, NULL, 0, ?)`
        )
        .run(input.runId, now);
    });

    tx();
    const created = this.getRun(input.runId);
    if (!created) {
      throw new Error(`Failed to persist newly created loop run "${input.runId}"`);
    }
    return created;
  }

  transitionState(input: TransitionStateInput): LoopRunRecord {
    const now = input.nowMs ?? Date.now();

    const tx = this.db.transaction((): LoopRunRecord => {
      const existingRow = this.db
        .prepare<[string], RawLoopRunRow>('SELECT * FROM loop_runs WHERE run_id = ?')
        .get(input.runId);
      if (!existingRow) {
        throw new Error(`Loop run "${input.runId}" not found`);
      }

      const fromState = existingRow.state;
      if (TERMINAL_LOOP_STATES.has(fromState)) {
        throw new Error(`Cannot transition terminal loop run "${input.runId}" out of ${fromState}`);
      }

      const legalTargets = ALLOWED_FSM_TRANSITIONS[fromState];
      if (!input.recoveryTransition && !legalTargets.has(input.toState)) {
        throw new Error(`Illegal FSM transition for "${input.runId}": ${fromState} -> ${input.toState}`);
      }

      const nextStatus = statusForLoopState(input.toState);
      const nextIter = input.iteration ?? existingRow.iteration;
      const tokensDelta = Math.max(0, input.tokensDelta ?? 0);
      const webCallsDelta = Math.max(0, input.webCallsDelta ?? 0);

      const seqRow = this.db
        .prepare<[string, number], { max_seq: number | null }>(
          'SELECT MAX(seq) AS max_seq FROM loop_checkpoints WHERE run_id = ? AND iteration = ?'
        )
        .get(input.runId, nextIter);
      const nextSeq = (seqRow?.max_seq ?? -1) + 1;

      this.db
        .prepare(
          `UPDATE loop_runs SET
            state = ?,
            status = ?,
            worktree_path = COALESCE(?, worktree_path),
            branch_name = COALESCE(?, branch_name),
            base_sha = COALESCE(?, base_sha),
            best_tree_sha = COALESCE(?, best_tree_sha),
            current_tree_sha = COALESCE(?, current_tree_sha),
            iteration = ?,
            tokens_used = tokens_used + ?,
            web_calls_used = web_calls_used + ?,
            termination_reason = COALESCE(?, termination_reason),
            dlq_id = COALESCE(?, dlq_id),
            updated_at = ?
          WHERE run_id = ?`
        )
        .run(
          input.toState,
          nextStatus,
          input.worktreePath !== undefined ? input.worktreePath : null,
          input.branchName !== undefined ? input.branchName : null,
          input.baseSha !== undefined ? input.baseSha : null,
          input.bestTreeSha !== undefined ? input.bestTreeSha : null,
          input.currentTreeSha !== undefined ? input.currentTreeSha : null,
          nextIter,
          tokensDelta,
          webCallsDelta,
          input.terminationReason !== undefined ? input.terminationReason : null,
          input.dlqId !== undefined ? input.dlqId : null,
          now,
          input.runId
        );

      this.db
        .prepare(
          `INSERT INTO loop_checkpoints (
            run_id, iteration, seq, from_state, to_state,
            tree_sha, progress_vector_json, error_fingerprint, tokens_delta, created_at
          ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`
        )
        .run(
          input.runId,
          nextIter,
          nextSeq,
          fromState,
          input.toState,
          input.treeSha ?? input.currentTreeSha ?? existingRow.current_tree_sha,
          input.progressVector ? JSON.stringify(input.progressVector) : null,
          input.errorFingerprint ?? null,
          tokensDelta,
          now
        );

      const updated = this.db
        .prepare<[string], RawLoopRunRow>('SELECT * FROM loop_runs WHERE run_id = ?')
        .get(input.runId);
      if (!updated) {
        throw new Error(`Loop run "${input.runId}" disappeared after update`);
      }
      return mapRunRow(updated);
    });

    return tx();
  }

  recordFailureLedger(input: {
    readonly runId: string;
    readonly iteration: number;
    readonly hypothesis: string;
    readonly errorSignature: string;
    readonly ruledOutReason: string;
    readonly treeSha?: string | null;
    readonly reverted: boolean;
    readonly nowMs?: number;
  }): void {
    const now = input.nowMs ?? Date.now();
    this.db
      .prepare(
        `INSERT OR REPLACE INTO loop_failure_ledger (
          run_id, iteration, hypothesis, error_signature, ruled_out_reason,
          tree_sha, reverted, created_at
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?)`
      )
      .run(
        input.runId,
        input.iteration,
        input.hypothesis,
        input.errorSignature,
        input.ruledOutReason,
        input.treeSha ?? null,
        input.reverted ? 1 : 0,
        now
      );
  }

  getRun(runId: string): LoopRunRecord | null {
    const row = this.db
      .prepare<[string], RawLoopRunRow>('SELECT * FROM loop_runs WHERE run_id = ?')
      .get(runId);
    return row ? mapRunRow(row) : null;
  }

  getCheckpoints(runId: string): readonly LoopCheckpointRecord[] {
    const rows = this.db
      .prepare<[string], RawCheckpointRow>(
        'SELECT * FROM loop_checkpoints WHERE run_id = ? ORDER BY iteration ASC, seq ASC'
      )
      .all(runId);
    return rows.map(mapCheckpointRow);
  }

  getFailureLedger(runId: string): readonly LoopFailureLedgerRecord[] {
    const rows = this.db
      .prepare<[string], RawFailureRow>(
        'SELECT * FROM loop_failure_ledger WHERE run_id = ? ORDER BY iteration ASC'
      )
      .all(runId);
    return rows.map(mapFailureRow);
  }

  listRunningRuns(): readonly LoopRunRecord[] {
    const rows = this.db
      .prepare<[], RawLoopRunRow>(
        "SELECT * FROM loop_runs WHERE status = 'running' ORDER BY updated_at ASC"
      )
      .all();
    return rows.map(mapRunRow);
  }

  listRuns(limit = 50): readonly LoopRunRecord[] {
    const capped = Math.max(1, Math.min(200, Math.floor(limit)));
    const rows = this.db
      .prepare<[number], RawLoopRunRow>('SELECT * FROM loop_runs ORDER BY updated_at DESC LIMIT ?')
      .all(capped);
    return rows.map(mapRunRow);
  }
}
