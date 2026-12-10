---
name: gravitas
description: >
  Enforces GRAVITAS reliability contracts, scoped reconnaissance, adaptive planning,
  and hash-linked evidence verification via ASE MCP tools and CLI hooks. Use when
  implementing, debugging, refactoring, or migrating code that requires verified
  completion. Excludes read-only Q&A without repository mutations.
---

# GRAVITAS -- Engineering Reliability Runtime

> **Threat Model:** GRAVITAS defends against a **careless or overeager agent**, not a malicious adversary with arbitrary host shell execution. Hooks, scope guards, and hash-linked evidence prevent accidental ungrounded edits, scope drift, silent staleness, and premature "done" claims; they are workflow reliability controls, not OS sandboxing.

**One rule above all:** Report what actually happened, not what you intended.
Every completion claim must rest on fresh `gravitas_verify` output recorded after the last workspace mutation.

## Scope

Applies to all repository-changing engineering work executed through the ASE MCP server (`gravitas_contract`, `gravitas_decide`, `gravitas_guard`, `gravitas_evidence`, `gravitas_verify`) and the `gravitas` CLI/hooks (`PreToolUse` / `Stop`).

## Preflight

1. When `PreToolUse` / `Stop` hooks are active (`plugins/gravitas-antigravity`), reads, scope checks, and completion gating run mechanically without extra MCP round-trips.
2. When hooks are unavailable, create a frozen task contract with `gravitas_contract` (`action: "create"`) declaring `objective`, `mode`, `allowed_write_scope`, `forbidden_scope`, `acceptance_criteria`, and `required_validators` (preferring `.gravitas.json` repo validators), and run `gravitas_decide` for multi-file or high-stakes tasks.

## Procedure

1. **Ground before mutating (Invariant 1):** Read target files, tests, and callers. `PreToolUse` auto-grounds `view_file` / `read_file` reads; when hooks are unavailable, call `gravitas_evidence` (`action: "record_read"`). If the file changes on disk before editing, `gravitas_guard` rejects the write with `STALE_READ` until re-read.
2. **Pre-action guard (Invariants 2 & 4):** `PreToolUse` (or manual `gravitas_guard` when hooks are absent) blocks writes to `.git/`, `.env*`, databases, and Gravitas control files (`BASELINE_DENY`), out-of-scope paths, read-only mode mutations, unallowlisted mutating shell commands, and exact retries of failed actions. Broad scopes like `.` trigger `force_ask`.
3. **Automatic staleness tracking (Invariant 3):** Each `gravitas_verify` run snapshots a deterministic workspace fingerprint (`git diff` + untracked files). Any subsequent workspace change marks prior validator runs `STALE` automatically—even without `record_mutation`.
4. **Never exact-retry failures (Invariant 4):** On failure, record `record_failure` with the action fingerprint. Retrying the identical action is blocked until `resolve_failure` is recorded with a changed diagnosis/strategy.
5. **Verify & Gate (Invariants 3, 5, 6):** Run `gravitas_verify` (`action: "run_validator"`) for every required validator, then `gravitas_verify` (`action: "completion_gate"`). Agent-defined validators are flagged `[agent-defined validators]` in the receipt.

## Decisions

| Condition | Planning Tier | Action |
|---|---|---|
| Single file, low uncertainty | `direct` | Target read + targeted validator |
| Multiple files or shared module | `compact` | Dependency read + impact validators |
| Security, auth, migration, destructive | `deep` | Subsystem read + full validators + reviewer/auditor |
| Repeated failures or scope expanded | `replan` | Create new contract or request `user_approved: true` |

## Output Contract

Report only observed `gravitas_verify` verdicts (`VERDICT: PASS` or `VERDICT: FAIL -- [reason]`), changed files, `workspace_fingerprint`, and `chain_head_hash`.

## Verification

Completion is gated by `gravitas_verify` (`action: "completion_gate"`) and the `Stop` hook (`gravitas stop-gate`). All `acceptance_criteria` and `required_validators` must have fresh `PASS` evidence matching the current `workspace_fingerprint` with an intact SHA-256 hash chain and external anchor log.

## Stop and Escalate

If `gravitas_guard` returns `force_ask` or `completion_gate` fails, stop and present the exact failing output, stale/missing criteria, and unresolved fingerprints.

## Anti-Patterns

- Editing existing files without a fresh server-hashed `record_read` entry.
- Mutating frozen contracts without `user_approved: true`.
- Claiming completion when workspace mutations occurred after the last validator run.
- Retrying byte-identical failing commands without recording `resolve_failure`.
- Bypassing `allowed_write_scope` instead of amending the contract.

## Examples

```json
{
  "tool": "gravitas_contract",
  "arguments": {
    "action": "create",
    "objective": "Fix session timeout validation",
    "mode": "implement",
    "allowed_write_scope": ["src/auth"],
    "acceptance_criteria": [
      { "id": "ac-1", "description": "Auth tests pass", "validator_id": "vitest" }
    ],
    "required_validators": ["vitest"]
  }
}
```
