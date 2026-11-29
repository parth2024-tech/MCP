export const LOOP_STATES = [
  'ADMIT',
  'ISOLATE_WORKTREE',
  'GROUND_CONTEXT',
  'PLAN',
  'MUTATE',
  'VERIFY_MACHINE',
  'REVIEW_INDEPENDENT',
  'CONVERGED',
  'ESCALATE_HUMAN',
  'ABORT_ROLLBACK',
] as const;

export type LoopState = (typeof LOOP_STATES)[number];

export const TERMINAL_LOOP_STATES: ReadonlySet<LoopState> = new Set([
  'CONVERGED',
  'ESCALATE_HUMAN',
  'ABORT_ROLLBACK',
]);

export type LoopStatus = 'running' | 'converged' | 'escalated' | 'aborted';

export type LoopProfileId = 'code-fix' | 'refactor' | 'eval-regression';

export interface LoopProfile {
  readonly id: LoopProfileId;
  readonly description: string;
  readonly defaultMaxIterations: number;
  readonly defaultMaxFiles: number;
  readonly defaultMaxChangedLines: number;
  readonly forbidPreExistingAssertionEdits: boolean;
  readonly requireEvalGateOnRetrievalTouch: boolean;
}

export const LOOP_PROFILES: Readonly<Record<LoopProfileId, LoopProfile>> = {
  'code-fix': {
    id: 'code-fix',
    description: 'Targeted bugfix or type-error remediation inside scoped files',
    defaultMaxIterations: 5,
    defaultMaxFiles: 10,
    defaultMaxChangedLines: 400,
    forbidPreExistingAssertionEdits: true,
    requireEvalGateOnRetrievalTouch: true,
  },
  refactor: {
    id: 'refactor',
    description: 'Bounded structural refactor preserving behavior and assertions',
    defaultMaxIterations: 5,
    defaultMaxFiles: 10,
    defaultMaxChangedLines: 400,
    forbidPreExistingAssertionEdits: false,
    requireEvalGateOnRetrievalTouch: true,
  },
  'eval-regression': {
    id: 'eval-regression',
    description: 'Retrieval/routing regression fix gated by quantitative eval thresholds',
    defaultMaxIterations: 5,
    defaultMaxFiles: 10,
    defaultMaxChangedLines: 400,
    forbidPreExistingAssertionEdits: false,
    requireEvalGateOnRetrievalTouch: true,
  },
};

export interface MachineOracle {
  readonly testCommand?: string;
  readonly tsc?: boolean;
  readonly sgScan?: boolean;
  readonly evalThreshold?: {
    readonly metric: string;
    readonly minValue: number;
  };
  readonly customCommand?: string;
}

export interface ProgressVector {
  readonly tscErrors: number;
  readonly sgViolations: number;
  readonly failedTests: number;
  readonly targetEvalScore: number | null;
  readonly diffSize: number;
  readonly diffLines?: number;
}

export interface GroundingPreCheckResult {
  readonly decision: 'HIT' | 'FALLBACK_REQUIRED' | 'ABSTAIN';
  readonly missingEntities?: readonly string[];
}

export interface AdmissionContractInput {
  readonly goal: string;
  readonly profile?: LoopProfileId;
  readonly repoPath?: string;
  readonly oracle?: MachineOracle;
  readonly allowedGlobs: readonly string[];
  readonly maxFiles?: number;
  readonly maxChangedLines?: number;
  readonly maxIterations?: number;
  readonly deadlineMs?: number;
  readonly tokenBudget?: number;
  readonly webCallsCap?: number;
  readonly allowSecurityRuleEdits?: boolean;
}

export interface NormalizedAdmissionContract {
  readonly goal: string;
  readonly profile: LoopProfileId;
  readonly repoPath: string;
  readonly oracle: MachineOracle;
  readonly allowedGlobs: readonly string[];
  readonly maxFiles: number;
  readonly maxChangedLines: number;
  readonly maxIterations: number;
  readonly deadlineMs: number;
  readonly tokenBudget: number;
  readonly webCallsCap: number;
}

export type AdmissionRejectionCode =
  | 'HUMAN_REQUIRED'
  | 'MISSING_ORACLE'
  | 'FORBIDDEN_ACTION'
  | 'INVALID_SCOPE'
  | 'ABSTAIN_GROUNDING_FAILED'
  | 'INVALID_BUDGET';

export interface AdmissionDecision {
  readonly admitted: boolean;
  readonly reasonCode: 'ADMITTED' | AdmissionRejectionCode;
  readonly message: string;
  readonly contract?: NormalizedAdmissionContract;
  readonly missingEntities?: readonly string[];
}

export interface LoopRunRecord {
  readonly runId: string;
  readonly profile: LoopProfileId;
  readonly goal: string;
  readonly contractJson: string;
  readonly state: LoopState;
  readonly status: LoopStatus;
  readonly worktreePath: string | null;
  readonly branchName: string | null;
  readonly baseSha: string | null;
  readonly bestTreeSha: string | null;
  readonly currentTreeSha: string | null;
  readonly iteration: number;
  readonly maxIterations: number;
  readonly deadlineAt: number;
  readonly tokenBudget: number;
  readonly tokensUsed: number;
  readonly webCallsCap: number;
  readonly webCallsUsed: number;
  readonly terminationReason: string | null;
  readonly dlqId: number | null;
  readonly createdAt: number;
  readonly updatedAt: number;
}

export interface LoopCheckpointRecord {
  readonly runId: string;
  readonly iteration: number;
  readonly seq: number;
  readonly fromState: LoopState;
  readonly toState: LoopState;
  readonly treeSha: string | null;
  readonly progressVectorJson: string | null;
  readonly errorFingerprint: string | null;
  readonly tokensDelta: number;
  readonly createdAt: number;
}

export interface LoopFailureLedgerRecord {
  readonly runId: string;
  readonly iteration: number;
  readonly hypothesis: string;
  readonly errorSignature: string;
  readonly ruledOutReason: string;
  readonly treeSha: string | null;
  readonly reverted: boolean;
  readonly createdAt: number;
}

export interface WorktreeSandboxHandle {
  readonly runId: string;
  readonly repoPath: string;
  readonly worktreePath: string;
  readonly branchName: string;
  readonly baseSha: string;
  readonly baseTreeSha: string;
}

export interface WorktreeSnapshotDiff {
  readonly treeSha: string;
  readonly filesChanged: number;
  readonly changedLines: number;
  readonly touchedPaths: readonly string[];
  readonly outOfScopePaths: readonly string[];
  readonly newSymlinks: readonly string[];
  readonly escapedPaths: readonly string[];
  readonly withinCaps: boolean;
  readonly violationReason: string | null;
}

export interface RecoveryActionRecord {
  readonly runId: string;
  readonly previousState: LoopState;
  readonly action: 'resumed' | 'rolled_back_aborted';
  readonly worktreeCleaned: boolean;
  readonly locksReleased: number;
  readonly dlqId: number | null;
  readonly reason: string;
}
