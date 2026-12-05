export const GRAVITAS_MODES = [
  'answer',
  'research',
  'plan',
  'review',
  'security-review',
  'implement',
  'debug',
  'migration',
] as const;

export type GravitasMode = (typeof GRAVITAS_MODES)[number];

export const READ_ONLY_MODES: ReadonlySet<GravitasMode> = new Set([
  'answer',
  'research',
  'plan',
  'review',
  'security-review',
]);

export const MODE_ALIASES: Readonly<Record<string, GravitasMode>> = {
  'plan-only': 'plan',
  'review-only': 'review',
};

export const FAIL_CLOSED_MODE: GravitasMode = 'answer';

export function normalizeMode(mode: unknown): GravitasMode {
  if (typeof mode !== 'string') {
    return FAIL_CLOSED_MODE;
  }
  const trimmed = mode.trim().toLowerCase();
  const aliased = MODE_ALIASES[trimmed] ?? trimmed;
  return (GRAVITAS_MODES as readonly string[]).includes(aliased)
    ? (aliased as GravitasMode)
    : FAIL_CLOSED_MODE;
}

export type EffortProfile = 'eco' | 'balanced' | 'deep';
export type PlanningLevel = 'direct' | 'compact' | 'deep' | 'replan';
export type ContextDepth = 'target' | 'dependency' | 'subsystem';
export type VerificationDepth = 'targeted' | 'impact' | 'full';
export type DelegationRole =
  | 'none'
  | 'investigator'
  | 'reviewer'
  | 'impact-auditor'
  | 'test-adversary';

export type ValidatorAuthority = 'repo-config' | 'user-declared' | 'agent-defined';

export interface PolicySignals {
  readonly read_only?: boolean;
  readonly trivial?: boolean;
  readonly destructive?: boolean;
  readonly security?: boolean;
  readonly auth?: boolean;
  readonly migration?: boolean;
  readonly dependent_files?: boolean;
  readonly shared_module?: boolean;
  readonly broad_fanout?: boolean;
  readonly uncertainty?: 'low' | 'medium' | 'high';
  readonly files?: number;
  readonly repeated_failures?: number;
  readonly assumptions_invalidated?: boolean;
  readonly scope_expanded?: boolean;
  readonly validator_failure?: string;
  readonly localization_uncertain?: boolean;
  readonly independent_workstreams?: number;
  readonly strict?: boolean;
}

export interface PolicyDecisionRecord {
  readonly planning: PlanningLevel;
  readonly context_depth: ContextDepth;
  readonly verification_depth: VerificationDepth;
  readonly delegation: DelegationRole;
  readonly reason_codes: readonly string[];
  readonly mode?: GravitasMode;
}

export interface AcceptanceCriterion {
  readonly id: string;
  readonly description: string;
  readonly validator_id: string;
}

export interface ContractValidator {
  readonly id: string;
  readonly command: readonly string[];
  readonly description?: string;
  readonly timeout_ms?: number;
  readonly authority?: ValidatorAuthority;
}

export interface TaskContract {
  readonly contract_id: string;
  readonly session_id: string;
  readonly objective: string;
  readonly mode: GravitasMode;
  readonly effort_profile: EffortProfile;
  readonly allowed_write_scope: readonly string[];
  readonly forbidden_scope: readonly string[];
  readonly acceptance_criteria: readonly AcceptanceCriterion[];
  readonly required_validators: readonly string[];
  readonly validators: readonly ContractValidator[];
  readonly repo_root: string;
  readonly contract_hash: string;
  readonly frozen: boolean;
  readonly created_at: string;
  readonly updated_at: string;
}

export type ActionKind = 'read' | 'write' | 'execute' | 'network';
export type MutationLevel = 'none' | 'scoped' | 'destructive';
export type GuardDecision = 'allow' | 'deny' | 'force_ask';

export interface NormalizedAction {
  readonly tool: string;
  readonly kind: ActionKind;
  readonly mutation: MutationLevel;
  readonly paths: readonly string[];
  readonly command?: string;
  readonly args?: Record<string, unknown>;
}

export interface ActionGuardResult {
  readonly decision: GuardDecision;
  readonly reason: string;
  readonly reason_code: string;
  readonly fingerprint: string;
  readonly mutation_level: MutationLevel;
}

export type EvidenceKind =
  | 'read'
  | 'mutation'
  | 'validator'
  | 'failure'
  | 'failure_resolution';

export type Verdict = 'PASS' | 'FAIL';

export interface EvidenceEntry {
  readonly id: number;
  readonly contract_id: string;
  readonly seq: number;
  readonly prev_hash: string;
  readonly entry_hash: string;
  readonly kind: EvidenceKind;
  readonly target_paths: readonly string[];
  readonly file_sha256: string | null;
  readonly workspace_fingerprint: string | null;
  readonly validator_id: string | null;
  readonly validator_authority: ValidatorAuthority | null;
  readonly command: readonly string[] | null;
  readonly exit_code: number | null;
  readonly verdict: Verdict | null;
  readonly output_excerpt: string | null;
  readonly fingerprint: string | null;
  readonly resolution_note: string | null;
  readonly created_at: string;
}

export interface CriterionStatus {
  readonly id: string;
  readonly description: string;
  readonly validator_id: string;
  readonly authority: ValidatorAuthority;
  readonly status: 'PASS' | 'FAIL' | 'MISSING' | 'STALE';
  readonly evidence_seq: number | null;
}

export interface CompletionReceipt {
  readonly contract_id: string;
  readonly contract_hash: string;
  readonly verdict: Verdict;
  readonly formatted_verdict: string;
  readonly reason: string;
  readonly chain_valid: boolean;
  readonly chain_head_hash: string;
  readonly chain_row_count: number;
  readonly anchor_valid: boolean;
  readonly last_mutation_seq: number;
  readonly workspace_fingerprint: string;
  readonly has_agent_defined_validators: boolean;
  readonly criteria_status: readonly CriterionStatus[];
  readonly missing_validators: readonly string[];
  readonly unresolved_failures: readonly string[];
  readonly generated_at: string;
}
