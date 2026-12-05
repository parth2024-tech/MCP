---
name: gravitas
description: >
  Enforces GRAVITAS reliability contracts, scoped reconnaissance, adaptive planning,
  and hash-linked evidence verification via ASE MCP tools. Use when implementing,
  debugging, refactoring, or migrating code that requires verified completion.
  Excludes read-only Q&A without repository mutations.
---

# GRAVITAS -- Engineering Reliability Runtime (ASE MCP Integration)

**One rule above all:** Report what actually happened, not what you intended.
Every completion claim must rest on fresh `gravitas_verify` output recorded after the last mutation.

## Scope

Applies to all repository-changing engineering work executed through the ASE MCP server (`gravitas_contract`, `gravitas_decide`, `gravitas_guard`, `gravitas_evidence`, `gravitas_verify`).

## Preflight

1. Create a task contract with `gravitas_contract` (`action: "create"`) declaring `objective`, `mode`, `allowed_write_scope`, `forbidden_scope`, `acceptance_criteria`, and `required_validators`.
2. Run `gravitas_decide` with task risk `signals` to record the planning tier (`direct | compact | deep | replan`).

## Procedure

1. **Ground before mutating (Invariant 1):** Read target files, tests, and callers; record each read via `gravitas_evidence` (`action: "record_read"`).
2. **Pre-action guard (Invariants 2 & 4):** Call `gravitas_guard` before mutating files or executing shell commands. Honor `deny` and `force_ask` decisions.
3. **Record mutations:** Call `gravitas_evidence` (`action: "record_mutation"`) after editing files; this automatically marks prior validator runs stale.
4. **Never exact-retry failures (Invariant 4):** On failure, record `record_failure` with the action fingerprint. Do not retry the identical action until `resolve_failure` is recorded with a changed diagnosis/strategy.
5. **Verify & Gate (Invariants 3, 5, 6):** Run `gravitas_verify` (`action: "run_validator"`) for every required validator, then `gravitas_verify` (`action: "completion_gate"`).

## Decisions

| Condition | Planning Tier | Action |
|---|---|---|
| Single file, low uncertainty | `direct` | Target read + targeted validator |
| Multiple files or shared module | `compact` | Dependency read + impact validators |
| Security, auth, migration, destructive | `deep` | Subsystem read + full validators + reviewer/auditor |
| Repeated failures or scope expanded | `replan` | Update contract/strategy before proceeding |

## Output Contract

Report only observed `gravitas_verify` verdicts (`VERDICT: PASS` or `VERDICT: FAIL -- [reason]`), changed files, and `chain_head_hash`.

## Verification

Completion is gated by `gravitas_verify` (`action: "completion_gate"`). All `acceptance_criteria` and `required_validators` must have `PASS` evidence with `seq >= last_mutation_seq` and an intact SHA-256 hash chain.

## Stop and Escalate

If `gravitas_guard` returns `force_ask` or `completion_gate` fails after strategy adjustment, stop and present the exact failing output and unresolved fingerprints.

## Anti-Patterns

- Editing existing files without a prior `record_read` entry.
- Claiming completion from stale validator runs executed before the last mutation.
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
    "required_validators": ["vitest"],
    "validators": [
      { "id": "vitest", "command": ["npx", "vitest", "run", "tests/auth.test.ts"] }
    ]
  }
}
```
