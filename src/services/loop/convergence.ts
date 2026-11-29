import crypto from 'crypto';
import type { LoopCheckpointRecord, LoopRunRecord, ProgressVector } from './loop-types';

export const HARD_MAX_ITERATIONS = 8;
export const DEFAULT_EVAL_EPSILON = 0.005;
export const DEFAULT_MIN_NEXT_ITER_TOKENS = 800;

export type ProgressRelation = 'IMPROVED' | 'TIED' | 'REGRESSED';

export type DecidingMetric =
  | 'tscErrors'
  | 'sgViolations'
  | 'failedTests'
  | 'targetEvalScore'
  | 'diffLines'
  | 'NONE';

export interface ProgressComparisonResult {
  readonly relation: ProgressRelation;
  readonly decidingMetric: DecidingMetric;
  readonly hardRegression: boolean;
  readonly requiresRollback: boolean;
  readonly isZeroImprovementOverBest: boolean;
  readonly deltas: {
    readonly tscErrors: number;
    readonly sgViolations: number;
    readonly failedTests: number;
    readonly targetEvalScore: number | null;
    readonly diffLines: number;
  };
}

function getDiffLines(v: ProgressVector): number {
  return v.diffLines ?? v.diffSize;
}

/**
 * Lexicographic ProgressVector comparator:
 *   tscErrors ↓ > sgViolations ↓ > failedTests ↓ > targetEvalScore ↑ (eps >= 0.005) > diffLines ↓
 *
 * Any increase in `tscErrors` or `failedTests` over baseline (`best_tree_sha`) is a hard
 * regression requiring sandbox rollback and `reverted = 1` in `loop_failure_ledger`.
 */
export function compareProgressVectors(
  candidate: ProgressVector,
  baseline: ProgressVector,
  options: { readonly evalEps?: number } = {}
): ProgressComparisonResult {
  const eps = Math.max(DEFAULT_EVAL_EPSILON, options.evalEps ?? DEFAULT_EVAL_EPSILON);
  const candDiffLines = getDiffLines(candidate);
  const baseDiffLines = getDiffLines(baseline);

  const tscDelta = candidate.tscErrors - baseline.tscErrors;
  const sgDelta = candidate.sgViolations - baseline.sgViolations;
  const testsDelta = candidate.failedTests - baseline.failedTests;
  const diffLinesDelta = candDiffLines - baseDiffLines;
  const evalDelta =
    candidate.targetEvalScore !== null && baseline.targetEvalScore !== null
      ? candidate.targetEvalScore - baseline.targetEvalScore
      : null;

  const hardRegression = tscDelta > 0 || testsDelta > 0;

  let relation: ProgressRelation = 'TIED';
  let decidingMetric: DecidingMetric = 'NONE';

  if (tscDelta !== 0) {
    relation = tscDelta < 0 ? 'IMPROVED' : 'REGRESSED';
    decidingMetric = 'tscErrors';
  } else if (sgDelta !== 0) {
    relation = sgDelta < 0 ? 'IMPROVED' : 'REGRESSED';
    decidingMetric = 'sgViolations';
  } else if (testsDelta !== 0) {
    relation = testsDelta < 0 ? 'IMPROVED' : 'REGRESSED';
    decidingMetric = 'failedTests';
  } else if (candidate.targetEvalScore !== null || baseline.targetEvalScore !== null) {
    if (baseline.targetEvalScore === null && candidate.targetEvalScore !== null) {
      relation = 'IMPROVED';
      decidingMetric = 'targetEvalScore';
    } else if (baseline.targetEvalScore !== null && candidate.targetEvalScore === null) {
      relation = 'REGRESSED';
      decidingMetric = 'targetEvalScore';
    } else if (evalDelta !== null && Math.abs(evalDelta) >= eps) {
      relation = evalDelta > 0 ? 'IMPROVED' : 'REGRESSED';
      decidingMetric = 'targetEvalScore';
    } else if (diffLinesDelta !== 0) {
      relation = diffLinesDelta < 0 ? 'IMPROVED' : 'REGRESSED';
      decidingMetric = 'diffLines';
    }
  } else if (diffLinesDelta !== 0) {
    relation = diffLinesDelta < 0 ? 'IMPROVED' : 'REGRESSED';
    decidingMetric = 'diffLines';
  }

  return {
    relation,
    decidingMetric,
    hardRegression,
    requiresRollback: hardRegression,
    isZeroImprovementOverBest: relation !== 'IMPROVED',
    deltas: {
      tscErrors: tscDelta,
      sgViolations: sgDelta,
      failedTests: testsDelta,
      targetEvalScore: evalDelta !== null ? Number(evalDelta.toFixed(6)) : null,
      diffLines: diffLinesDelta,
    },
  };
}

const ANSI_ESCAPE_RE = /[\x1b\x9b]\[[0-9;?]*[ -/]*[@-~]|\x1b\][^\x07]*(?:\x07|\x1b\\)/g;
const ISO_TIMESTAMP_RE =
  /\b\d{4}-\d{2}-\d{2}[T ]\d{2}:\d{2}:\d{2}(?:\.\d+)?(?:Z|[+-]\d{2}:?\d{2})?\b/g;
const CLOCK_TIMESTAMP_RE = /\b\d{2}:\d{2}:\d{2}(?:\.\d+)?\b/g;
const TIMING_RE = /\b\d+(?:\.\d+)?\s*(?:ms|s)\b/g;
const PID_PREFIXED_RE = /\b(?:pid|PID)[=:\s#]*\d+\b|\[\s*(?:pid|PID)[=:\s#]*\d+\s*\]|\bprocess\s+\d+\b/gi;
const TEMP_WORKTREE_RE = /(?:\/private)?(?:\/var)?\/tmp\/[A-Za-z0-9._-]+(?:\/\.worktrees\/[A-Za-z0-9._-]+)?/g;
const WIN_TEMP_WORKTREE_RE = /[A-Za-z]:\\(?:Users\\[^\\]+\\AppData\\Local\\Temp|Temp)\\[A-Za-z0-9._-]+/g;

function escapeRegExp(literal: string): string {
  return literal.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

/**
 * Normalizes noisy compiler/test stderr before hashing or prompt compaction by stripping:
 * - ANSI escape codes
 * - Temp worktree root paths (<WT>)
 * - Timings (\d+ms / \d+\.\d+s -> <DURATION>)
 * - Timestamps -> <TS>
 * - Process IDs -> <PID>
 */
export function normalizeErrorOutput(rawError: string, worktreePath?: string): string {
  if (!rawError) return '';
  let text = rawError.replace(/\r\n?/g, '\n').replace(ANSI_ESCAPE_RE, '');

  if (worktreePath && worktreePath.trim().length > 0) {
    const rawTrimmed = worktreePath.trim();
    const slashNorm = rawTrimmed.replace(/\\/g, '/').replace(/\/+$/, '');
    const variants = Array.from(new Set([rawTrimmed, slashNorm])).sort((a, b) => b.length - a.length);
    for (const v of variants) {
      text = text.replace(new RegExp(escapeRegExp(v), 'g'), '<WT>');
    }
  }

  text = text
    .replace(TEMP_WORKTREE_RE, '<WT>')
    .replace(WIN_TEMP_WORKTREE_RE, '<WT>')
    .replace(ISO_TIMESTAMP_RE, '<TS>')
    .replace(CLOCK_TIMESTAMP_RE, '<TS>')
    .replace(TIMING_RE, '<DURATION>')
    .replace(PID_PREFIXED_RE, '<PID>');

  const lines = text.split('\n').map((l) => l.trimEnd());
  return lines.join('\n').replace(/\n{3,}/g, '\n\n').trim();
}

export function fingerprintError(
  rawError: string,
  worktreePath?: string
): { readonly normalized: string; readonly fingerprint: string } {
  const normalized = normalizeErrorOutput(rawError, worktreePath);
  if (normalized.length === 0) {
    return { normalized: '', fingerprint: '' };
  }
  const fingerprint = crypto.createHash('sha256').update(normalized, 'utf8').digest('hex');
  return { normalized, fingerprint };
}

export type OscillationRuleCode =
  | 'DUPLICATE_ERROR_FINGERPRINT'
  | 'REVISITED_TREE_SHA'
  | 'STAGNATION_NO_IMPROVEMENT';

export interface OscillationEvaluationInput {
  readonly currentIteration: number;
  readonly currentTreeSha: string;
  readonly currentErrorFingerprint: string | null;
  readonly comparisonVsBest: ProgressComparisonResult;
  readonly checkpoints: readonly LoopCheckpointRecord[];
  readonly initialBaselineVector?: ProgressVector;
}

export interface OscillationEvaluationResult {
  readonly tripped: boolean;
  readonly abortReason: 'OSCILLATION_ABORT' | null;
  readonly triggeredRules: readonly OscillationRuleCode[];
  readonly details: string;
  readonly consecutiveNoImprovementCount: number;
}

interface IterSnapshot {
  readonly iteration: number;
  treeSha: string | null;
  errorFingerprint: string | null;
  progressVector: ProgressVector | null;
}

const MUTATION_VERIFY_STATES = new Set([
  'MUTATE',
  'VERIFY_MACHINE',
  'REVIEW_INDEPENDENT',
  'CONVERGED',
]);

function parseVectorSafe(json: string | null): ProgressVector | null {
  if (!json) return null;
  try {
    const parsed = JSON.parse(json) as Partial<ProgressVector>;
    if (
      typeof parsed.tscErrors === 'number' &&
      typeof parsed.sgViolations === 'number' &&
      typeof parsed.failedTests === 'number'
    ) {
      return {
        tscErrors: parsed.tscErrors,
        sgViolations: parsed.sgViolations,
        failedTests: parsed.failedTests,
        targetEvalScore: typeof parsed.targetEvalScore === 'number' ? parsed.targetEvalScore : null,
        diffSize: typeof parsed.diffSize === 'number' ? parsed.diffSize : 0,
        diffLines: typeof parsed.diffLines === 'number' ? parsed.diffLines : undefined,
      };
    }
    return null;
  } catch {
    return null;
  }
}

/**
 * Deterministic 3-Rule Anti-Oscillation Breaker:
 *  (a) Duplicate normalized error_fingerprint in 2 consecutive iterations.
 *  (b) Revisited post-mutation tree_sha (A -> B -> A or A -> A) from loop_checkpoints.
 *  (c) 2 consecutive iterations with zero lexicographic improvement over best_tree_sha.
 */
export function evaluateAntiOscillation(input: OscillationEvaluationInput): OscillationEvaluationResult {
  const byIter = new Map<number, IterSnapshot>();
  const priorPostMutationTrees = new Set<string>();
  let iterZeroBaseline: ProgressVector | null = input.initialBaselineVector ?? null;

  const sorted = [...input.checkpoints].sort(
    (a, b) => a.iteration - b.iteration || a.seq - b.seq || a.createdAt - b.createdAt
  );

  for (const cp of sorted) {
    if (cp.iteration === 0 && cp.progressVectorJson && !iterZeroBaseline) {
      iterZeroBaseline = parseVectorSafe(cp.progressVectorJson);
    }
    if (cp.iteration < 1 || cp.iteration >= input.currentIteration) continue;

    if (
      cp.treeSha &&
      (MUTATION_VERIFY_STATES.has(cp.toState) || cp.fromState === 'MUTATE' || cp.progressVectorJson !== null)
    ) {
      priorPostMutationTrees.add(cp.treeSha);
    }

    let snap = byIter.get(cp.iteration);
    if (!snap) {
      snap = { iteration: cp.iteration, treeSha: null, errorFingerprint: null, progressVector: null };
      byIter.set(cp.iteration, snap);
    }
    if (cp.treeSha) snap.treeSha = cp.treeSha;
    if (cp.errorFingerprint) snap.errorFingerprint = cp.errorFingerprint;
    const vec = parseVectorSafe(cp.progressVectorJson);
    if (vec) snap.progressVector = vec;
  }

  const priorIters = Array.from(byIter.values()).sort((a, b) => a.iteration - b.iteration);
  const lastIter = priorIters.length > 0 ? priorIters[priorIters.length - 1] : null;
  const triggeredRules: OscillationRuleCode[] = [];
  const reasons: string[] = [];

  // Rule (a): duplicate error_fingerprint in 2 consecutive iterations
  const curFp = input.currentErrorFingerprint?.trim() ?? '';
  const prevFp = lastIter?.errorFingerprint?.trim() ?? '';
  if (curFp.length > 0 && prevFp.length > 0 && curFp === prevFp) {
    triggeredRules.push('DUPLICATE_ERROR_FINGERPRINT');
    reasons.push(
      `Duplicate normalized error_fingerprint across consecutive iterations ${lastIter?.iteration} and ${input.currentIteration}`
    );
  }

  // Rule (b): revisited tree_sha (A -> B -> A or A -> A)
  if (input.currentTreeSha && priorPostMutationTrees.has(input.currentTreeSha)) {
    triggeredRules.push('REVISITED_TREE_SHA');
    reasons.push(`Revisited prior post-mutation tree_sha (${input.currentTreeSha.slice(0, 10)})`);
  }

  // Rule (c): 2 consecutive iterations with zero lexicographic improvement over best_tree_sha
  let priorNoImproveStreak = 0;
  let runningBest: ProgressVector | null = iterZeroBaseline;
  for (const snap of priorIters) {
    if (!snap.progressVector) continue;
    if (!runningBest) {
      runningBest = snap.progressVector;
      priorNoImproveStreak = 0;
      continue;
    }
    const cmp = compareProgressVectors(snap.progressVector, runningBest);
    if (cmp.relation === 'IMPROVED') {
      runningBest = snap.progressVector;
      priorNoImproveStreak = 0;
    } else {
      priorNoImproveStreak += 1;
    }
  }

  const consecutiveNoImprovementCount = input.comparisonVsBest.isZeroImprovementOverBest
    ? priorNoImproveStreak + 1
    : 0;

  if (consecutiveNoImprovementCount >= 2) {
    triggeredRules.push('STAGNATION_NO_IMPROVEMENT');
    reasons.push(
      `${consecutiveNoImprovementCount} consecutive iterations produced zero lexicographic improvement over best_tree_sha`
    );
  }

  const tripped = triggeredRules.length > 0;
  return {
    tripped,
    abortReason: tripped ? 'OSCILLATION_ABORT' : null,
    triggeredRules,
    details: reasons.join('; '),
    consecutiveNoImprovementCount,
  };
}

export interface WebBudgetReader {
  getWebBudgetUsage(
    providerId: string,
    utcDate?: string
  ): { readonly callsUsed: number; readonly usdSpent: number };
}

export interface BudgetGuardInput {
  readonly run: Pick<
    LoopRunRecord,
    'iteration' | 'maxIterations' | 'deadlineAt' | 'tokenBudget' | 'tokensUsed' | 'webCallsCap' | 'webCallsUsed'
  >;
  readonly nowMs?: number;
  readonly minNextIterationTokens?: number;
  readonly ragStore?: WebBudgetReader;
  readonly webProviderIds?: readonly string[];
  readonly baselineRagWebCalls?: number;
  readonly utcDate?: string;
  readonly externalAbortSignal?: AbortSignal;
}

export type BudgetAbortCode =
  | 'MAX_ITERATIONS_EXCEEDED'
  | 'DEADLINE_EXCEEDED'
  | 'TOKEN_BUDGET_EXHAUSTED';

export interface BudgetGuardDecision {
  readonly allowed: boolean;
  readonly abortCode: BudgetAbortCode | null;
  readonly reason: string | null;
  readonly effectiveMaxIterations: number;
  readonly remainingIterations: number;
  readonly remainingMs: number;
  readonly tokensRemaining: number;
  readonly allowWebFallback: boolean;
  readonly webFallbackDisabledReason: 'WEB_CALLS_CAP_REACHED' | null;
  readonly effectiveWebCallsUsed: number;
  readonly webCallsRemaining: number;
  readonly ragWebCallsDelta: number;
  readonly signal: AbortSignal;
}

export function readTotalRagWebCalls(
  ragStore: WebBudgetReader | undefined,
  providerIds: readonly string[],
  utcDate?: string
): number {
  if (!ragStore || providerIds.length === 0) return 0;
  let total = 0;
  for (const pid of providerIds) {
    total += ragStore.getWebBudgetUsage(pid, utcDate).callsUsed;
  }
  return total;
}

/**
 * 4-Ceiling Pre-Iteration Budget Guard:
 *  1. max_iterations (clamped <= 8)
 *  2. deadline_at (propagates remaining ms as an AbortSignal)
 *  3. token_budget (reserves minimum tokens required for the next iteration)
 *  4. web_calls_cap (coupled to `rag_web_budget` deltas; exhaustion disables Tier 3 fallback only)
 */
export function evaluateBudgetGuard(input: BudgetGuardInput): BudgetGuardDecision {
  const nowMs = input.nowMs ?? Date.now();
  const effectiveMaxIterations = Math.min(HARD_MAX_ITERATIONS, Math.max(1, input.run.maxIterations));
  const remainingIterations = Math.max(0, effectiveMaxIterations - input.run.iteration);
  const remainingMs = Math.max(0, input.run.deadlineAt - nowMs);
  const tokensRemaining = Math.max(0, input.run.tokenBudget - input.run.tokensUsed);
  const minReserve = Math.max(1, input.minNextIterationTokens ?? DEFAULT_MIN_NEXT_ITER_TOKENS);

  const providers = input.webProviderIds ?? ['firecrawl', 'brave'];
  const currentRagCalls = readTotalRagWebCalls(input.ragStore, providers, input.utcDate);
  const ragWebCallsDelta =
    input.baselineRagWebCalls !== undefined
      ? Math.max(0, currentRagCalls - input.baselineRagWebCalls)
      : 0;
  const effectiveWebCallsUsed = input.run.webCallsUsed + ragWebCallsDelta;
  const webCallsRemaining = Math.max(0, input.run.webCallsCap - effectiveWebCallsUsed);
  const allowWebFallback = input.run.webCallsCap > 0 && webCallsRemaining > 0;
  const webFallbackDisabledReason = allowWebFallback ? null : 'WEB_CALLS_CAP_REACHED';

  let abortCode: BudgetAbortCode | null = null;
  let reason: string | null = null;

  if (input.run.iteration >= effectiveMaxIterations) {
    abortCode = 'MAX_ITERATIONS_EXCEEDED';
    reason = `Iteration ceiling reached (${input.run.iteration}/${effectiveMaxIterations})`;
  } else if (input.run.deadlineAt - nowMs <= 0 || input.externalAbortSignal?.aborted) {
    abortCode = 'DEADLINE_EXCEEDED';
    reason =
      input.externalAbortSignal?.aborted
        ? 'External AbortSignal triggered before iteration start'
        : `Deadline exceeded (remaining=${input.run.deadlineAt - nowMs}ms)`;
  } else if (tokensRemaining < minReserve) {
    abortCode = 'TOKEN_BUDGET_EXHAUSTED';
    reason = `Token budget remaining (${tokensRemaining}) below minimum next-iteration reserve (${minReserve})`;
  }

  let signal: AbortSignal;
  if (abortCode === 'DEADLINE_EXCEEDED') {
    signal = AbortSignal.abort(reason ?? 'DEADLINE_EXCEEDED');
  } else {
    const safeTimeoutMs = Math.max(1, Math.min(remainingMs, 0x7fffffff));
    const timeoutSig = AbortSignal.timeout(safeTimeoutMs);
    signal = input.externalAbortSignal
      ? AbortSignal.any([input.externalAbortSignal, timeoutSig])
      : timeoutSig;
  }

  return {
    allowed: abortCode === null,
    abortCode,
    reason,
    effectiveMaxIterations,
    remainingIterations,
    remainingMs,
    tokensRemaining,
    allowWebFallback,
    webFallbackDisabledReason,
    effectiveWebCallsUsed,
    webCallsRemaining,
    ragWebCallsDelta,
    signal,
  };
}
