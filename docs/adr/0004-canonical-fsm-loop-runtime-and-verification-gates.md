# 4. Canonical FSM Loop Runtime and Verification Gates

Date: 2026-11-30

## Status

Accepted

## Context

The repository previously accumulated overlapping loop and orchestration primitives:
- `src/services/goal-loop-engine.ts` (`run_goal_loop`): in-memory string-only evaluator using Babel `errorRecovery: true` + 3 substring heuristics, no git worktree isolation, no `tsc`/`sg`/`vitest` execution, and up to `max_tries = 20`.
- `src/loops/task-loops.ts` (`run_task_loop`): static 5-step checklist whose Loop 1 handler fabricated Loops 2–4 by appending hardcoded comments as `"sub-agent-executor"` while bypassing SQLite persistence (`orchestration-worker.js`) in favor of unguarded Redis keys.
- `src/loops/code-loops.ts` (`refine_and_write`): hardcoded empty rule lists (`never_do_rules: []`, `ast_rules: []`), mutated files directly on the main working tree, and called unguarded Redis + stale Neo4j `ASTIndexer.indexFile`.
- `src/tools/get_loop_state.ts`: compiled in `dist/` but omitted from `register_agent.ts` non-admin RBAC capability maps and broken when Redis was unavailable.
- `src/services/orchestration-db.js`: defaulted its SQLite path to `path.join(__dirname, 'orchestration.db')`, causing split-brain databases between `src/services/orchestration.db` and `dist/src/services/orchestration.db`, omitted `PRAGMA busy_timeout = 5000`, called `this.redis.*` without `isRedisAvailable()`, and kept an idle Piscina worker (`minThreads: 1`).

## Decision

Collapse all autonomous code convergence onto **one canonical finite state machine** (`src/services/loop/`) wired into `run_goal_loop` and `get_loop_state` (`developer`, `reviewer`, `audit`), parameterized by pluggable profiles (`code-fix`, `refactor`, `eval-regression`):

### 1. Canonical FSM & SQLite WAL Ledger (`orchestration-db.js`)
- Anchor default database location to `path.join(getAseHome(), 'orchestration.db')` (preserving `ASE_ORCHESTRATION_DB` and explicit/in-memory constructor overrides for tests).
- Set `PRAGMA journal_mode = WAL`, `PRAGMA synchronous = NORMAL`, `PRAGMA busy_timeout = 5000`, and `PRAGMA foreign_keys = ON` on both `orchestration-db.js` and `dead-letter-queue.ts`; set Piscina `minThreads: 0`; guard every Redis read/write with `isRedisAvailable()`.
- Explicitly typed 10-state FSM: `ADMIT` -> `ISOLATE_WORKTREE` -> `GROUND_CONTEXT` -> `PLAN` -> `MUTATE` -> `VERIFY_MACHINE` -> `REVIEW_INDEPENDENT` -> (`CONVERGED` | `ESCALATE_HUMAN` | `ABORT_ROLLBACK`).
- Tables `loop_runs`, `loop_checkpoints`, and `loop_failure_ledger` use explicit Unix ms (`INTEGER NOT NULL`) across all timestamp columns (no `unixepoch()` seconds), enforce `idx_loop_runs_status ON loop_runs(status)`, and couple terminal states via `CHECK` constraints:
  - `(status = 'running' AND state NOT IN ('CONVERGED','ESCALATE_HUMAN','ABORT_ROLLBACK'))`
  - `(status = 'converged' AND state = 'CONVERGED')`
  - `(status = 'escalated' AND state = 'ESCALATE_HUMAN')`
  - `(status = 'aborted' AND state = 'ABORT_ROLLBACK')`

### 2. Strict Admission Gate & `rag_query` Grounding
- Require an explicit machine-verifiable oracle (`testCommand`, `tsc`, `sgScan`, `evalThreshold`, or bounded `customCommand`); reject open-ended subjective tasks with `HUMAN_REQUIRED`.
- Hard-block forbidden actions (`git push`, force reset on `main`, `.env`/secret files, CI/security-rule mutations, schema drops) across goals, globs, and commands.
- Abort admission immediately if `rag_query` grounding returns `ABSTAIN` on missing internal entities.

### 3. Worktree Isolation, Ephemeral Index Snapshots, & Symlink Guards
- Isolate mutating runs inside ephemeral worktrees via `WorktreeManager` branched from a clean `base_sha`.
- Capture snapshots using an ephemeral `GIT_INDEX_FILE` (`git add -A` + `git write-tree`, deleting temp index in `finally`) so both unstaged edits and untracked files are captured without mutating the real git index. Rollback via `git read-tree --reset -u <tree_sha>` + `git clean -fd`.
- Compute `maxFiles`, `maxChangedLines`, and `allowedGlobs` compliance directly from the snapshot diff against `base_sha`.
- Block all newly introduced symlinks (git mode `120000`) and enforce `fs.realpathSync` containment inside the worktree root for every touched path.

### 4. Convergence Physics, Budgets, & 4-Slot Stateless Context
- Progress vector: `(tsc_errors, sg_violations, failed_tests, target_eval_score, diff_size)`.
- Trip `OSCILLATION_ABORT` on repeated error+tree fingerprints, `A -> B -> A` tree cycles, or two consecutive non-improving cycles. Enforce 4 independent ceilings (`maxIterations` default 5 / hard cap 8, `deadline_at`, `token_budget`, `web_calls_cap`).
- Reconstruct per-iteration context statelessly inside fixed token budgets across 4 slots: `(1) Immutable Contract`, `(2) Grounded Evidence`, `(3) Compact Failure Ledger (<= 2 lines/iter)`, `(4) Current Delta Only`.

### 5. Decoupled Layer A + Layer B Anti-Reward-Hacking Gates & DLQ Hand-Off
- Layer A staged verification (`targeted` -> `just verify` -> conditional `just rag-eval` / `just eval-routing`).
- Layer B deterministic diff/AST auditor rejects:
  - deleted or weakened `expect(...)` assertions (assertion-count drops);
  - added `.skip`, `.only`, or `it.todo` markers;
  - newly introduced `any` / `as any`, `@ts-ignore`, `@ts-expect-error`, or `eslint-disable`;
  - `// TODO` or `FIXME` placeholders;
  - tautological assertions (e.g., `expect(true).toBe(true)`, constant-equal assertions);
  - empty `catch {}` blocks;
  - unauthorized edits to pre-existing test assertions under the `code-fix` profile;
  - writes escaping `allowedGlobs` or introducing symlinks.
- Emit structured hand-off diagnostics (`handoff_json`) to `DeadLetterQueue` on non-converged exits and reconcile orphaned `running` runs on startup.

## Consequences

### Positive
- Eliminates three diverging loop engines, split-brain SQLite files, idle Piscina workers, and Redis crashes when offline.
- Enforces deterministic rollback, blast-radius bounds, and anti-reward-hacking checks independently of model output.

### Neutral / Mitigations
- Legacy tools `refine_and_write` and `rollback_write` remain as thin backward-compatible adapters without Neo4j, unguarded Redis, or broken regex transforms; `run_task_loop` drops fabricated Loop 2–4 simulation.
