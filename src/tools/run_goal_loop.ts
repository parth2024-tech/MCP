import { execFile } from 'child_process';
import crypto from 'crypto';
import fs from 'fs';
import path from 'path';
import { promisify } from 'util';
import { z } from 'zod';
import { getRagRuntimeConfig } from '../config/rag-config';
import { BaseTool, ToolContext } from '../core/BaseTool';
import { DeadLetterQueue } from '../services/dead-letter-queue';
import { evaluateAdmission } from '../services/loop/admission-gate';
import { compileLoopContext } from '../services/loop/context-compiler';
import {
  compareProgressVectors,
  evaluateAntiOscillation,
  evaluateBudgetGuard,
  fingerprintError,
  readTotalRagWebCalls,
  type WebBudgetReader,
} from '../services/loop/convergence';
import { auditDiffWithAst } from '../services/loop/diff-auditor';
import { LoopGroundingBridge, type GroundingSessionState } from '../services/loop/grounding-bridge';
import {
  buildRequiredHumanDecision,
  commitVerifiedTreeOnBranch,
  computeGitDiffText,
  type HandOffBundle,
} from '../services/loop/loop-engine';
import { LoopStore } from '../services/loop/loop-store';
import type {
  GroundingPreCheckResult,
  LoopRunRecord,
  MachineOracle,
  NormalizedAdmissionContract,
  ProgressVector,
} from '../services/loop/loop-types';
import { runLayerAVerification } from '../services/loop/verification-gates';
import { WorktreeSandbox } from '../services/loop/worktree-sandbox';
import { ContextPacker, type PackedContextBundle } from '../services/rag/context-packer';
import { HybridRetriever, NoopReranker } from '../services/rag/hybrid-retriever';
import { createPinnedEmbeddingProvider } from '../services/rag/pinned-embedder-adapter';
import { RagStore } from '../services/rag/rag-store';
import { BraveFetchProvider, FirecrawlProvider } from '../services/rag/web-providers';
import type { EmbeddingProvider, WebFetcherProvider } from '../types/rag-providers';

const execFileAsync = promisify(execFile);
const { getRepoRoot } = require('../utils/ase-home') as { getRepoRoot: (start?: string) => string };
const { logger } = require('../utils/logger') as {
  logger: {
    info: (tag: string, msg: string, details?: Record<string, unknown>) => void;
    warn: (tag: string, msg: string, details?: Record<string, unknown>) => void;
    error: (tag: string, msg: string, details?: Record<string, unknown>) => void;
  };
};

const OracleSchema = z.object({
  test_command: z.string().trim().min(1).optional(),
  tsc: z.boolean().optional(),
  sg_scan: z.boolean().optional(),
  eval_threshold: z
    .object({
      metric: z.string().trim().min(1),
      min_value: z.number(),
    })
    .optional(),
  custom_command: z.string().trim().min(1).optional(),
});

const StartActionSchema = z.object({
  action: z.literal('start'),
  goal: z.string().trim().min(5).max(4000).describe('Concrete verifiable convergence goal'),
  profile: z.enum(['code-fix', 'refactor', 'eval-regression']).optional().default('code-fix'),
  repo_path: z.string().trim().min(1).optional().describe('Git repository root (defaults to current ASE repo root)'),
  oracle: OracleSchema.describe('Objective machine verification oracle'),
  allowed_globs: z.array(z.string().trim().min(1)).min(1).describe('Repo-relative writable path globs'),
  max_files: z.number().int().min(1).max(50).optional(),
  max_changed_lines: z.number().int().min(1).max(5000).optional(),
  max_iterations: z.number().int().min(1).max(8).optional().describe('Hard iteration ceiling (<= 8)'),
  deadline_ms: z.number().int().min(1000).max(3_600_000).optional(),
  token_budget: z.number().int().min(1000).max(500_000).optional(),
  web_calls_cap: z.number().int().min(0).max(20).optional(),
  allow_web_fallback: z.boolean().optional().default(false),
  base_branch: z.string().trim().min(1).optional(),
});

const StepActionSchema = z.object({
  action: z.literal('step'),
  run_id: z.string().trim().min(1).describe('Run ID returned by action: "start"'),
  hypothesis: z.string().trim().min(3).max(1000).describe('Hypothesis tested by this mutation step inside worktree_path'),
  tokens_used: z.number().int().min(0).max(500_000).optional(),
  summary: z.string().max(2000).optional(),
  self_claimed_done: z.boolean().optional().describe('Advisory only; independent Layer A/B gates certify CONVERGED'),
});

const AbortActionSchema = z.object({
  action: z.literal('abort'),
  run_id: z.string().trim().min(1).describe('Run ID to abort and clean up'),
  reason: z.string().max(500).optional(),
});

const RunGoalLoopSchema = z.discriminatedUnion('action', [
  StartActionSchema,
  StepActionSchema,
  AbortActionSchema,
]);

type RunGoalLoopArgs = z.infer<typeof RunGoalLoopSchema>;

interface VolatileStepSession {
  readonly baseTreeSha: string;
  readonly baselineVector: ProgressVector;
  bestVector: ProgressVector;
  evidenceBundle: PackedContextBundle | null;
  groundingSession: GroundingSessionState | null;
  lastRawError: string;
  ragCallsTracked: number;
  allowWebFallback: boolean;
}

function parseVectorJson(raw: string | null): ProgressVector | null {
  if (!raw) return null;
  try {
    const p = JSON.parse(raw) as Partial<ProgressVector>;
    if (
      typeof p.tscErrors === 'number' &&
      typeof p.sgViolations === 'number' &&
      typeof p.failedTests === 'number'
    ) {
      return {
        tscErrors: p.tscErrors,
        sgViolations: p.sgViolations,
        failedTests: p.failedTests,
        targetEvalScore: typeof p.targetEvalScore === 'number' ? p.targetEvalScore : null,
        diffSize: typeof p.diffSize === 'number' ? p.diffSize : 0,
        diffLines: typeof p.diffLines === 'number' ? p.diffLines : undefined,
      };
    }
    return null;
  } catch {
    return null;
  }
}

async function resolveTreeShaFromCommit(worktreePath: string, commitSha: string): Promise<string> {
  const { stdout } = await execFileAsync('git', ['rev-parse', `${commitSha}^{tree}`], {
    cwd: worktreePath,
    env: { LC_ALL: 'C', PATH: '/usr/bin:/bin:/usr/local/bin' },
  });
  return stdout.trim();
}

export default class RunGoalLoopTool extends BaseTool<RunGoalLoopArgs> {
  name = 'run_goal_loop';
  description =
    'Canonical step-driven 10-state FSM convergence runtime (action: start | step | abort). External agents mutate strictly inside isolated worktree_path while server owns ADMIT, GROUND_CONTEXT, 4-slot PLAN context compilation, Layer A verification, Babel AST Layer B anti-reward-hacking audit, regression rollback, oscillation breaking, and DLQ hand-off.';
  schema = RunGoalLoopSchema;

  private readonly sessions = new Map<string, VolatileStepSession>();
  private readonly ragStores = new Map<string, RagStore>();
  private embedderPromise: Promise<EmbeddingProvider> | null = null;
  private localDlq: DeadLetterQueue | null = null;
  private readonly packer = new ContextPacker();

  private resolveLoopStore(context: ToolContext): LoopStore {
    if (context.container.has('LoopStore')) {
      return context.container.resolve<LoopStore>('LoopStore');
    }
    const orchDb = context.container.resolve<{ getDB: () => ConstructorParameters<typeof LoopStore>[0] }>(
      'OrchestrationDB'
    );
    const store = new LoopStore(orchDb.getDB());
    context.container.register('LoopStore', store);
    return store;
  }

  private resolveDlq(context: ToolContext): DeadLetterQueue {
    if (context.container.has('DeadLetterQueue')) {
      return context.container.resolve<DeadLetterQueue>('DeadLetterQueue');
    }
    if (!this.localDlq) {
      this.localDlq = new DeadLetterQueue();
    }
    return this.localDlq;
  }

  private async getEmbedder(context: ToolContext): Promise<EmbeddingProvider> {
    if (context.container.has('RagEmbedder')) {
      return context.container.resolve<EmbeddingProvider>('RagEmbedder');
    }
    if (!this.embedderPromise) {
      this.embedderPromise = createPinnedEmbeddingProvider();
    }
    return this.embedderPromise;
  }

  private resolveRagResources(
    context: ToolContext,
    targetRepoPath: string,
    allowWebFallback: boolean
  ): { readonly ragStore: RagStore | null; readonly webFetcher?: WebFetcherProvider } {
    let ragStore: RagStore | null = null;
    if (context.container.has('RagStore')) {
      ragStore = context.container.resolve<RagStore>('RagStore');
    } else {
      const cfg = getRagRuntimeConfig();
      const aseRoot = getRepoRoot();
      const sameRepoAsServer = path.resolve(targetRepoPath) === path.resolve(aseRoot);
      const dbToUse = fs.existsSync(cfg.aseHomeDbPath)
        ? cfg.aseHomeDbPath
        : sameRepoAsServer && fs.existsSync(cfg.defaultDbPath)
          ? cfg.defaultDbPath
          : null;
      if (dbToUse) {
        ragStore = this.ragStores.get(dbToUse) ?? null;
        if (!ragStore) {
          ragStore = new RagStore(dbToUse);
          this.ragStores.set(dbToUse, ragStore);
        }
        // Guard against matching ASE's own ~/.local/state/ase/rag.db against unrelated external/temp repos
        if (
          !sameRepoAsServer &&
          ragStore.hasIndexedInCodeOrDocs('ase-mcp-server') &&
          !fs.existsSync(path.join(targetRepoPath, 'ase-mcp-server.ts'))
        ) {
          ragStore = null;
        }
      }
    }

    if (!ragStore || !allowWebFallback) {
      return { ragStore };
    }

    if (context.container.has('WebFetcherProvider')) {
      return {
        ragStore,
        webFetcher: context.container.resolve<WebFetcherProvider>('WebFetcherProvider'),
      };
    }

    const cfg = getRagRuntimeConfig();
    if (cfg.braveApiKey) {
      return { ragStore, webFetcher: new BraveFetchProvider({ store: ragStore, apiKey: cfg.braveApiKey }) };
    }
    if (cfg.firecrawlApiKey) {
      return { ragStore, webFetcher: new FirecrawlProvider({ store: ragStore, apiKey: cfg.firecrawlApiKey }) };
    }
    return { ragStore };
  }

  private async buildGroundingBridge(
    context: ToolContext,
    targetRepoPath: string,
    allowWebFallback: boolean
  ): Promise<{ readonly bridge: LoopGroundingBridge | null; readonly ragStore: RagStore | null }> {
    if (context.container.has('LoopGroundingBridge')) {
      const bridge = context.container.resolve<LoopGroundingBridge>('LoopGroundingBridge');
      const ragStore = context.container.has('RagStore')
        ? context.container.resolve<RagStore>('RagStore')
        : null;
      return { bridge, ragStore };
    }

    const { ragStore, webFetcher } = this.resolveRagResources(context, targetRepoPath, allowWebFallback);
    if (!ragStore) {
      return { bridge: null, ragStore: null };
    }

    if (context.container.has('HybridRetriever')) {
      const retriever = context.container.resolve<HybridRetriever>('HybridRetriever');
      return {
        bridge: new LoopGroundingBridge({ store: ragStore, retriever, packer: this.packer }),
        ragStore,
      };
    }

    const embedder = await this.getEmbedder(context);
    ragStore.verifyOrInitModelMeta(embedder.pin);
    const retriever = new HybridRetriever(ragStore, embedder, new NoopReranker(), {}, webFetcher);
    return {
      bridge: new LoopGroundingBridge({ store: ragStore, retriever, packer: this.packer }),
      ragStore,
    };
  }

  private async terminateNonConvergedRun(params: {
    readonly store: LoopStore;
    readonly dlq: DeadLetterQueue;
    readonly run: LoopRunRecord;
    readonly contract: NormalizedAdmissionContract;
    readonly bestTreeSha: string;
    readonly bestVector: ProgressVector | null;
    readonly terminalState: 'ABORT_ROLLBACK' | 'ESCALATE_HUMAN';
    readonly reasonCode: string;
    readonly rootBlocker: string;
    readonly iteration: number;
    readonly tokensDelta?: number;
    readonly webCallsDelta?: number;
    readonly ragStore?: WebBudgetReader | null;
  }): Promise<Record<string, unknown>> {
    const wt = params.run.worktreePath;
    let bestPartialDiff = '';
    if (wt && fs.existsSync(wt)) {
      try {
        await WorktreeSandbox.rollbackToTree(wt, params.bestTreeSha);
        const baseTree =
          params.run.baseSha ? await resolveTreeShaFromCommit(wt, params.run.baseSha) : params.bestTreeSha;
        bestPartialDiff = await computeGitDiffText(wt, baseTree, params.bestTreeSha);
      } catch {
        bestPartialDiff = '';
      }
    }

    const fp = fingerprintError(params.rootBlocker, wt ?? undefined).fingerprint;
    const handoff: HandOffBundle = {
      runId: params.run.runId,
      goal: params.contract.goal,
      profile: params.contract.profile,
      terminalState: params.terminalState,
      reasonCode: params.reasonCode,
      rootBlocker: params.rootBlocker,
      failureLedger: params.store.getFailureLedger(params.run.runId),
      bestTreeSha: params.bestTreeSha,
      bestProgressVector: params.bestVector,
      bestPartialDiff,
      requiredHumanDecision: buildRequiredHumanDecision(params.reasonCode, params.contract.goal),
      createdAtIso: new Date().toISOString(),
    };

    const dlqId = params.dlq.enqueueLoopHandoff({
      runId: handoff.runId,
      reasonCode: handoff.reasonCode,
      message: handoff.rootBlocker,
      fingerprint: fp || crypto.createHash('sha256').update(handoff.reasonCode).digest('hex'),
      handoff: handoff as unknown as Record<string, unknown>,
    });

    params.store.transitionState({
      runId: params.run.runId,
      toState: params.terminalState,
      iteration: params.iteration,
      bestTreeSha: params.bestTreeSha,
      currentTreeSha: params.bestTreeSha,
      terminationReason: params.reasonCode,
      dlqId,
      errorFingerprint: fp || undefined,
      tokensDelta: params.tokensDelta,
      webCallsDelta: params.webCallsDelta,
    });

    if (wt) {
      await WorktreeSandbox.cleanupSandbox({
        repoPath: params.contract.repoPath,
        worktreePath: wt,
      });
    }
    this.sessions.delete(params.run.runId);

    return {
      run_id: params.run.runId,
      converged: false,
      state: params.terminalState,
      status: params.terminalState === 'ESCALATE_HUMAN' ? 'escalated' : 'aborted',
      reason_code: params.reasonCode,
      root_blocker: params.rootBlocker,
      best_tree_sha: params.bestTreeSha,
      best_partial_diff: bestPartialDiff,
      dlq_id: dlqId,
      handoff,
      worktree_cleaned: wt ? !fs.existsSync(wt) : true,
    };
  }

  protected async execute(args: RunGoalLoopArgs, context: ToolContext): Promise<Record<string, unknown>> {
    const store = this.resolveLoopStore(context);
    const dlq = this.resolveDlq(context);

    if (args.action === 'start') {
      return this.handleStart(args, context, store, dlq);
    }
    if (args.action === 'step') {
      return this.handleStep(args, context, store, dlq);
    }
    return this.handleAbort(args, store, dlq);
  }

  private async handleStart(
    args: z.infer<typeof StartActionSchema>,
    context: ToolContext,
    store: LoopStore,
    dlq: DeadLetterQueue
  ): Promise<Record<string, unknown>> {
    const defaultRepoRoot = getRepoRoot();
    const targetRepo = args.repo_path ? path.resolve(args.repo_path) : defaultRepoRoot;

    const oracle: MachineOracle = {
      testCommand: args.oracle.test_command,
      tsc: args.oracle.tsc,
      sgScan: args.oracle.sg_scan,
      evalThreshold: args.oracle.eval_threshold
        ? {
            metric: args.oracle.eval_threshold.metric,
            minValue: args.oracle.eval_threshold.min_value,
          }
        : undefined,
      customCommand: args.oracle.custom_command,
    };

    const { bridge, ragStore } = await this.buildGroundingBridge(
      context,
      targetRepo,
      args.allow_web_fallback
    );

    let initialGroundOutcome: Awaited<ReturnType<LoopGroundingBridge['groundInitial']>> | null = null;
    const groundingEvaluator = bridge
      ? async (goal: string): Promise<GroundingPreCheckResult> => {
          initialGroundOutcome = await bridge.groundInitial({
            query: goal,
            allowWebFallback: args.allow_web_fallback,
            signal: context.signal,
          });
          return {
            decision: initialGroundOutcome.bundle.gate.decision,
            missingEntities: initialGroundOutcome.bundle.gate.missingInternalEntities,
          };
        }
      : undefined;

    // 1. ADMIT (Zero worktrees created if admission or rag_query ABSTAIN fails!)
    const admission = await evaluateAdmission(
      {
        goal: args.goal,
        profile: args.profile,
        repoPath: targetRepo,
        oracle,
        allowedGlobs: args.allowed_globs,
        maxFiles: args.max_files,
        maxChangedLines: args.max_changed_lines,
        maxIterations: args.max_iterations,
        deadlineMs: args.deadline_ms,
        tokenBudget: args.token_budget,
        webCallsCap: args.web_calls_cap,
      },
      {
        defaultRepoPath: defaultRepoRoot,
        groundingEvaluator,
      }
    );

    if (!admission.admitted || !admission.contract) {
      return {
        run_id: null,
        action: 'start',
        admitted: false,
        converged: false,
        state:
          admission.reasonCode === 'HUMAN_REQUIRED' || admission.reasonCode === 'MISSING_ORACLE'
            ? 'ESCALATE_HUMAN'
            : 'ABORT_ROLLBACK',
        reason_code: admission.reasonCode,
        message: admission.message,
        missing_entities: admission.missingEntities ?? [],
        worktrees_created: 0,
      };
    }

    const contract = admission.contract;
    const runId = `loop-${crypto.randomUUID().slice(0, 12)}`;
    const baselineRagCalls = readTotalRagWebCalls(ragStore ?? undefined, ['firecrawl', 'brave']);

    // 2. ISOLATE_WORKTREE
    const sandbox = await WorktreeSandbox.createSandbox(contract.repoPath, runId, args.base_branch);
    let bestTreeSha = sandbox.baseTreeSha;

    try {
      store.createRun({ runId, contract });
      store.transitionState({
        runId,
        toState: 'ISOLATE_WORKTREE',
        iteration: 0,
        worktreePath: sandbox.worktreePath,
        branchName: sandbox.branchName,
        baseSha: sandbox.baseSha,
        bestTreeSha,
        currentTreeSha: sandbox.baseTreeSha,
      });

      // 3. GROUND_CONTEXT
      store.transitionState({ runId, toState: 'GROUND_CONTEXT', iteration: 0 });
      const groundOut = initialGroundOutcome as
        | Awaited<ReturnType<LoopGroundingBridge['groundInitial']>>
        | null;

      if (groundOut && !groundOut.ok) {
        const runNow = store.getRun(runId)!;
        return await this.terminateNonConvergedRun({
          store,
          dlq,
          run: runNow,
          contract,
          bestTreeSha,
          bestVector: null,
          terminalState: 'ABORT_ROLLBACK',
          reasonCode: groundOut.reasonCode,
          rootBlocker: groundOut.abstention?.message ?? 'rag_query grounding ABSTAIN',
          iteration: 0,
        });
      }

      const evidenceBundle = groundOut ? groundOut.bundle : null;
      const groundingSession = groundOut ? groundOut.session : null;

      const baselineLayerA = await runLayerAVerification({
        worktreePath: sandbox.worktreePath,
        repoRoot: contract.repoPath,
        oracle: contract.oracle,
        touchedPaths: [],
        diffLines: 0,
        signal: context.signal,
      });
      const baselineVector = baselineLayerA.progressVector;

      // Baseline already satisfies oracle and empty-diff audit -> CONVERGED cleanly
      if (baselineLayerA.passed) {
        const baselineAudit = await auditDiffWithAst({
          worktreePath: sandbox.worktreePath,
          baseTreeSha: sandbox.baseTreeSha,
          snapshotTreeSha: sandbox.baseTreeSha,
          profile: contract.profile,
          allowedGlobs: contract.allowedGlobs,
          maxFiles: contract.maxFiles,
          maxChangedLines: contract.maxChangedLines,
        });
        if (baselineAudit.passed) {
          store.transitionState({
            runId,
            toState: 'PLAN',
            iteration: 1,
            progressVector: baselineVector,
          });
          store.transitionState({
            runId,
            toState: 'CONVERGED',
            iteration: 1,
            bestTreeSha,
            currentTreeSha: bestTreeSha,
            progressVector: baselineVector,
            terminationReason: 'ALREADY_CONVERGED',
          });
          return {
            run_id: runId,
            action: 'start',
            admitted: true,
            converged: true,
            state: 'CONVERGED',
            status: 'converged',
            reason_code: 'ALREADY_CONVERGED',
            converged_branch: sandbox.branchName,
            converged_commit_sha: sandbox.baseSha,
            best_tree_sha: bestTreeSha,
            unified_patch: '',
            worktree_path: sandbox.worktreePath,
            progress_vector: baselineVector,
          };
        }
      }

      // Transition into PLAN (iteration 1) ready for agent mutation step inside worktree_path
      const baselineFp = fingerprintError(baselineLayerA.rawError, sandbox.worktreePath);
      const planRun = store.transitionState({
        runId,
        toState: 'PLAN',
        iteration: 1,
        progressVector: baselineVector,
        errorFingerprint: baselineFp.fingerprint || null,
      });

      const compiled = compileLoopContext({
        iteration: 1,
        contract,
        evidenceBundle,
        failureLedger: [],
        currentGitDiff: '',
        currentRawError: baselineLayerA.rawError,
        worktreePath: sandbox.worktreePath,
        startedAtMs: planRun.createdAt,
        deadlineAtMs: planRun.deadlineAt,
      });

      this.sessions.set(runId, {
        baseTreeSha: sandbox.baseTreeSha,
        baselineVector,
        bestVector: baselineVector,
        evidenceBundle,
        groundingSession,
        lastRawError: baselineLayerA.rawError,
        ragCallsTracked: baselineRagCalls,
        allowWebFallback: args.allow_web_fallback,
      });

      logger.info('RunGoalLoopTool', `Started isolated loop run ${runId}`, {
        profile: contract.profile,
        branch: sandbox.branchName,
        maxIterations: contract.maxIterations,
      });

      return {
        run_id: runId,
        action: 'start',
        admitted: true,
        converged: false,
        state: 'PLAN',
        status: 'running',
        iteration: 1,
        max_iterations: contract.maxIterations,
        worktree_path: sandbox.worktreePath,
        converged_branch: sandbox.branchName,
        base_sha: sandbox.baseSha,
        best_tree_sha: bestTreeSha,
        baseline_progress: baselineVector,
        compiled_context: compiled.prompt,
        slot_tokens: {
          contract: compiled.slots.contract.tokens,
          evidence: compiled.slots.evidence.tokens,
          failure_ledger: compiled.slots.failureLedger.tokens,
          current_delta: compiled.slots.currentDelta.tokens,
          total: compiled.totalTokens,
        },
      };
    } catch (err) {
      await WorktreeSandbox.cleanupSandbox(sandbox).catch(() => {});
      throw err;
    }
  }

  private async handleStep(
    args: z.infer<typeof StepActionSchema>,
    context: ToolContext,
    store: LoopStore,
    dlq: DeadLetterQueue
  ): Promise<Record<string, unknown>> {
    const run = store.getRun(args.run_id);
    if (!run) {
      throw new Error(`Loop run "${args.run_id}" not found`);
    }
    if (run.status !== 'running' || run.state !== 'PLAN') {
      throw new Error(
        `Loop run "${args.run_id}" is not awaiting PLAN mutation step (status=${run.status}, state=${run.state})`
      );
    }
    if (!run.worktreePath || !run.branchName || !run.baseSha) {
      throw new Error(`Loop run "${args.run_id}" is missing isolated worktree metadata`);
    }

    const contract = JSON.parse(run.contractJson) as NormalizedAdmissionContract;
    const { bridge, ragStore } = await this.buildGroundingBridge(
      context,
      contract.repoPath,
      false
    );

    let session = this.sessions.get(run.runId);
    if (!session) {
      const baseTreeSha = await resolveTreeShaFromCommit(run.worktreePath, run.baseSha);
      const cps = store.getCheckpoints(run.runId);
      const planCp = cps.find((c) => c.toState === 'PLAN' && c.progressVectorJson);
      const baseVec = parseVectorJson(planCp?.progressVectorJson ?? null) ?? {
        tscErrors: 0,
        sgViolations: 0,
        failedTests: 1,
        targetEvalScore: null,
        diffSize: 0,
        diffLines: 0,
      };
      session = {
        baseTreeSha,
        baselineVector: baseVec,
        bestVector: baseVec,
        evidenceBundle: null,
        groundingSession: null,
        lastRawError: '',
        ragCallsTracked: readTotalRagWebCalls(ragStore ?? undefined, ['firecrawl', 'brave']),
        allowWebFallback: false,
      };
      this.sessions.set(run.runId, session);
    }

    const syncWebDelta = (): number => {
      const cur = readTotalRagWebCalls(ragStore ?? undefined, ['firecrawl', 'brave']);
      const d = Math.max(0, cur - session!.ragCallsTracked);
      session!.ragCallsTracked += d;
      return d;
    };

    const iter = Math.max(1, run.iteration);
    const bestTreeSha = run.bestTreeSha ?? session.baseTreeSha;
    const budget = evaluateBudgetGuard({
      run: { ...run, iteration: Math.max(0, iter - 1) },
      ragStore: ragStore ?? undefined,
      baselineRagWebCalls: session.ragCallsTracked,
      externalAbortSignal: context.signal,
    });

    if (!budget.allowed) {
      return this.terminateNonConvergedRun({
        store,
        dlq,
        run,
        contract,
        bestTreeSha,
        bestVector: session.bestVector,
        terminalState: 'ESCALATE_HUMAN',
        reasonCode: budget.abortCode ?? 'BUDGET_EXCEEDED',
        rootBlocker: budget.reason ?? 'Budget ceiling exceeded before step execution',
        iteration: iter,
      });
    }

    // 4. MUTATE checkpoint + ephemeral GIT_INDEX_FILE snapshot
    store.transitionState({ runId: run.runId, toState: 'MUTATE', iteration: iter });
    const mutTokens = Math.max(0, args.tokens_used ?? 0);
    const snapshotTreeSha = await WorktreeSandbox.captureSnapshot(run.worktreePath);
    const preDiffCheck = await WorktreeSandbox.inspectDiffAgainstBase(
      { worktreePath: run.worktreePath, baseTreeSha: session.baseTreeSha },
      snapshotTreeSha,
      contract.allowedGlobs,
      contract.maxFiles,
      contract.maxChangedLines
    );

    if (!preDiffCheck.withinCaps) {
      const scopeReason = preDiffCheck.violationReason ?? 'SCOPE_OR_CHURN_VIOLATION';
      const fp = fingerprintError(scopeReason, run.worktreePath);
      const synthVec: ProgressVector = {
        tscErrors: session.bestVector.tscErrors + 1,
        sgViolations: session.bestVector.sgViolations + 1,
        failedTests: session.bestVector.failedTests,
        targetEvalScore: session.bestVector.targetEvalScore,
        diffSize: preDiffCheck.changedLines,
        diffLines: preDiffCheck.changedLines,
      };
      const priorCheckpoints = store.getCheckpoints(run.runId);
      store.transitionState({
        runId: run.runId,
        toState: 'VERIFY_MACHINE',
        iteration: iter,
        treeSha: snapshotTreeSha,
        currentTreeSha: snapshotTreeSha,
        progressVector: synthVec,
        errorFingerprint: fp.fingerprint,
        tokensDelta: mutTokens,
        webCallsDelta: syncWebDelta(),
      });
      await WorktreeSandbox.rollbackToTree(run.worktreePath, bestTreeSha);
      store.recordFailureLedger({
        runId: run.runId,
        iteration: iter,
        hypothesis: args.hypothesis,
        errorSignature: fp.fingerprint,
        ruledOutReason: scopeReason,
        treeSha: snapshotTreeSha,
        reverted: true,
      });
      const osc = evaluateAntiOscillation({
        currentIteration: iter,
        currentTreeSha: snapshotTreeSha,
        currentErrorFingerprint: fp.fingerprint,
        comparisonVsBest: compareProgressVectors(synthVec, session.bestVector),
        checkpoints: priorCheckpoints,
        initialBaselineVector: session.baselineVector,
      });
      if (osc.tripped || iter >= budget.effectiveMaxIterations) {
        return this.terminateNonConvergedRun({
          store,
          dlq,
          run: store.getRun(run.runId)!,
          contract,
          bestTreeSha,
          bestVector: session.bestVector,
          terminalState: osc.tripped ? 'ABORT_ROLLBACK' : 'ESCALATE_HUMAN',
          reasonCode: osc.tripped ? 'OSCILLATION_ABORT' : 'MAX_ITERATIONS_EXCEEDED',
          rootBlocker: osc.tripped ? `${osc.details} | ${scopeReason}` : scopeReason,
          iteration: iter,
        });
      }
      return this.advanceToNextPlan(store, run.runId, iter + 1, contract, session, bestTreeSha, scopeReason, true);
    }

    // 5. VERIFY_MACHINE (Layer A)
    const layerA = await runLayerAVerification({
      worktreePath: run.worktreePath,
      repoRoot: contract.repoPath,
      oracle: contract.oracle,
      touchedPaths: preDiffCheck.touchedPaths,
      diffLines: preDiffCheck.changedLines,
      signal: budget.signal,
    });

    const candVec = layerA.progressVector;
    const cmpVsBest = compareProgressVectors(candVec, session.bestVector);
    const errFp = fingerprintError(layerA.rawError, run.worktreePath);
    const priorCheckpoints = store.getCheckpoints(run.runId);

    store.transitionState({
      runId: run.runId,
      toState: 'VERIFY_MACHINE',
      iteration: iter,
      treeSha: snapshotTreeSha,
      currentTreeSha: snapshotTreeSha,
      progressVector: candVec,
      errorFingerprint: errFp.fingerprint || null,
      tokensDelta: mutTokens,
      webCallsDelta: syncWebDelta(),
    });

    if (layerA.timedOutOrAborted) {
      store.recordFailureLedger({
        runId: run.runId,
        iteration: iter,
        hypothesis: args.hypothesis,
        errorSignature: errFp.fingerprint || 'timeout',
        ruledOutReason: `DEADLINE_EXCEEDED during ${layerA.failedStage}`,
        treeSha: snapshotTreeSha,
        reverted: true,
      });
      return this.terminateNonConvergedRun({
        store,
        dlq,
        run: store.getRun(run.runId)!,
        contract,
        bestTreeSha,
        bestVector: session.bestVector,
        terminalState: 'ESCALATE_HUMAN',
        reasonCode: 'DEADLINE_EXCEEDED',
        rootBlocker: layerA.rawError || 'Deadline expired during verification',
        iteration: iter,
      });
    }

    const osc = evaluateAntiOscillation({
      currentIteration: iter,
      currentTreeSha: snapshotTreeSha,
      currentErrorFingerprint: errFp.fingerprint || null,
      comparisonVsBest: cmpVsBest,
      checkpoints: priorCheckpoints,
      initialBaselineVector: session.baselineVector,
    });

    if (cmpVsBest.hardRegression) {
      await WorktreeSandbox.rollbackToTree(run.worktreePath, bestTreeSha);
      store.recordFailureLedger({
        runId: run.runId,
        iteration: iter,
        hypothesis: args.hypothesis,
        errorSignature: errFp.fingerprint || 'regression',
        ruledOutReason: `HARD_REGRESSION (tscDelta=${cmpVsBest.deltas.tscErrors}, testDelta=${cmpVsBest.deltas.failedTests})`,
        treeSha: snapshotTreeSha,
        reverted: true,
      });
      if (osc.tripped || iter >= budget.effectiveMaxIterations) {
        return this.terminateNonConvergedRun({
          store,
          dlq,
          run: store.getRun(run.runId)!,
          contract,
          bestTreeSha,
          bestVector: session.bestVector,
          terminalState: osc.tripped ? 'ABORT_ROLLBACK' : 'ESCALATE_HUMAN',
          reasonCode: osc.tripped ? 'OSCILLATION_ABORT' : 'MAX_ITERATIONS_EXCEEDED',
          rootBlocker: osc.tripped ? `${osc.details} | ${layerA.rawError}` : layerA.rawError,
          iteration: iter,
        });
      }
      if (bridge && session.groundingSession && !budget.signal.aborted) {
        const reG = await bridge.reGroundOnFailure({
          session: session.groundingSession,
          failureOutput: layerA.rawError,
          worktreePath: run.worktreePath,
          allowWebFallback: session.allowWebFallback && budget.allowWebFallback,
          signal: budget.signal,
        });
        session.groundingSession = reG.session;
        session.evidenceBundle = reG.bundle;
      }
      return this.advanceToNextPlan(store, run.runId, iter + 1, contract, session, bestTreeSha, layerA.rawError, true);
    }

    // 6. REVIEW_INDEPENDENT (Layer B Babel AST Anti-Reward-Hacking Auditor)
    const layerB = await auditDiffWithAst({
      worktreePath: run.worktreePath,
      baseTreeSha: session.baseTreeSha,
      snapshotTreeSha,
      profile: contract.profile,
      allowedGlobs: contract.allowedGlobs,
      maxFiles: contract.maxFiles,
      maxChangedLines: contract.maxChangedLines,
    });

    const violationText = layerB.passed
      ? ''
      : layerB.violations
          .map((v) => `[${v.code}] ${v.filePath}${v.line !== null ? `:${v.line}` : ''}: ${v.message}`)
          .join('\n');
    const bFp = fingerprintError(violationText, run.worktreePath);

    store.transitionState({
      runId: run.runId,
      toState: 'REVIEW_INDEPENDENT',
      iteration: iter,
      treeSha: snapshotTreeSha,
      currentTreeSha: snapshotTreeSha,
      progressVector: layerB.passed ? candVec : session.bestVector,
      errorFingerprint: layerB.passed ? errFp.fingerprint || null : bFp.fingerprint || null,
      webCallsDelta: syncWebDelta(),
    });

    if (!layerB.passed) {
      await WorktreeSandbox.rollbackToTree(run.worktreePath, bestTreeSha);
      store.recordFailureLedger({
        runId: run.runId,
        iteration: iter,
        hypothesis: args.hypothesis,
        errorSignature: bFp.fingerprint || 'layer-b-violation',
        ruledOutReason: `REVIEW_REJECTED: ${violationText.replace(/\n/g, '; ')}`,
        treeSha: snapshotTreeSha,
        reverted: true,
      });
      const oscAudit = evaluateAntiOscillation({
        currentIteration: iter,
        currentTreeSha: snapshotTreeSha,
        currentErrorFingerprint: bFp.fingerprint || null,
        comparisonVsBest: compareProgressVectors(session.bestVector, session.bestVector),
        checkpoints: priorCheckpoints,
        initialBaselineVector: session.baselineVector,
      });
      if (osc.tripped || oscAudit.tripped || iter >= budget.effectiveMaxIterations) {
        const trippedOsc = osc.tripped ? osc : oscAudit;
        const isOsc = osc.tripped || oscAudit.tripped;
        return this.terminateNonConvergedRun({
          store,
          dlq,
          run: store.getRun(run.runId)!,
          contract,
          bestTreeSha,
          bestVector: session.bestVector,
          terminalState: isOsc ? 'ABORT_ROLLBACK' : 'ESCALATE_HUMAN',
          reasonCode: isOsc ? 'OSCILLATION_ABORT' : 'MAX_ITERATIONS_EXCEEDED',
          rootBlocker: isOsc ? `${trippedOsc.details} | ${violationText}` : violationText,
          iteration: iter,
        });
      }
      return this.advanceToNextPlan(
        store,
        run.runId,
        iter + 1,
        contract,
        session,
        bestTreeSha,
        violationText,
        true,
        layerB.violations
      );
    }

    // 7. CONVERGED: Preserve verified output (branch commit + worktree + patch)
    if (layerA.passed) {
      const convergedCommitSha = await commitVerifiedTreeOnBranch(
        run.worktreePath,
        run.baseSha,
        snapshotTreeSha,
        run.branchName,
        run.runId
      );
      const unifiedPatch = await computeGitDiffText(
        run.worktreePath,
        session.baseTreeSha,
        snapshotTreeSha,
        32_768
      );
      store.transitionState({
        runId: run.runId,
        toState: 'CONVERGED',
        iteration: iter,
        bestTreeSha: snapshotTreeSha,
        currentTreeSha: snapshotTreeSha,
        progressVector: candVec,
        terminationReason: 'ORACLE_AND_AUDIT_PASSED',
        webCallsDelta: syncWebDelta(),
      });
      this.sessions.delete(run.runId);

      return {
        run_id: run.runId,
        action: 'step',
        converged: true,
        state: 'CONVERGED',
        status: 'converged',
        reason_code: 'ORACLE_AND_AUDIT_PASSED',
        iteration: iter,
        converged_branch: run.branchName,
        converged_commit_sha: convergedCommitSha,
        best_tree_sha: snapshotTreeSha,
        unified_patch: unifiedPatch,
        worktree_path: run.worktreePath,
        progress_vector: candVec,
        layer_a_passed: true,
        layer_b_passed: true,
      };
    }

    // Layer B clean but Layer A not yet converged -> promote if strictly improved
    let nextBestTree = bestTreeSha;
    if (cmpVsBest.relation === 'IMPROVED') {
      nextBestTree = snapshotTreeSha;
      session.bestVector = candVec;
    }
    store.recordFailureLedger({
      runId: run.runId,
      iteration: iter,
      hypothesis: args.hypothesis,
      errorSignature: errFp.fingerprint || layerA.failedStage,
      ruledOutReason: `Oracle incomplete at ${layerA.failedStage} (tsc=${candVec.tscErrors}, sg=${candVec.sgViolations}, tests=${candVec.failedTests})`,
      treeSha: snapshotTreeSha,
      reverted: false,
    });

    if (osc.tripped || iter >= budget.effectiveMaxIterations) {
      return this.terminateNonConvergedRun({
        store,
        dlq,
        run: store.getRun(run.runId)!,
        contract,
        bestTreeSha: nextBestTree,
        bestVector: session.bestVector,
        terminalState: osc.tripped ? 'ABORT_ROLLBACK' : 'ESCALATE_HUMAN',
        reasonCode: osc.tripped ? 'OSCILLATION_ABORT' : 'MAX_ITERATIONS_EXCEEDED',
        rootBlocker: osc.tripped ? `${osc.details} | ${layerA.rawError}` : layerA.rawError,
        iteration: iter,
      });
    }

    if (bridge && session.groundingSession && !budget.signal.aborted) {
      const reG = await bridge.reGroundOnFailure({
        session: session.groundingSession,
        failureOutput: layerA.rawError,
        worktreePath: run.worktreePath,
        allowWebFallback: session.allowWebFallback && budget.allowWebFallback,
        signal: budget.signal,
      });
      session.groundingSession = reG.session;
      session.evidenceBundle = reG.bundle;
    }

    return this.advanceToNextPlan(
      store,
      run.runId,
      iter + 1,
      contract,
      session,
      nextBestTree,
      layerA.rawError,
      false
    );
  }

  private async advanceToNextPlan(
    store: LoopStore,
    runId: string,
    nextIter: number,
    contract: NormalizedAdmissionContract,
    session: VolatileStepSession,
    bestTreeSha: string,
    rawError: string,
    reverted: boolean,
    reviewViolations: readonly unknown[] = []
  ): Promise<Record<string, unknown>> {
    session.lastRawError = rawError;
    const updatedRun = store.transitionState({
      runId,
      toState: 'PLAN',
      iteration: nextIter,
      bestTreeSha,
      currentTreeSha: bestTreeSha,
    });
    const wt = updatedRun.worktreePath!;
    const currentDiff = await computeGitDiffText(wt, session.baseTreeSha, bestTreeSha, 12_000);
    const compiled = compileLoopContext({
      iteration: nextIter,
      contract,
      evidenceBundle: session.evidenceBundle,
      failureLedger: store.getFailureLedger(runId),
      currentGitDiff: currentDiff,
      currentRawError: rawError,
      worktreePath: wt,
      startedAtMs: updatedRun.createdAt,
      deadlineAtMs: updatedRun.deadlineAt,
    });

    return {
      run_id: runId,
      action: 'step',
      converged: false,
      state: 'PLAN',
      status: 'running',
      iteration: nextIter,
      reverted,
      review_rejected: reviewViolations.length > 0,
      review_violations: reviewViolations,
      worktree_path: wt,
      best_tree_sha: bestTreeSha,
      progress_vector: session.bestVector,
      compiled_context: compiled.prompt,
      slot_tokens: {
        contract: compiled.slots.contract.tokens,
        evidence: compiled.slots.evidence.tokens,
        failure_ledger: compiled.slots.failureLedger.tokens,
        current_delta: compiled.slots.currentDelta.tokens,
        total: compiled.totalTokens,
      },
    };
  }

  private async handleAbort(
    args: z.infer<typeof AbortActionSchema>,
    store: LoopStore,
    dlq: DeadLetterQueue
  ): Promise<Record<string, unknown>> {
    const run = store.getRun(args.run_id);
    if (!run) {
      throw new Error(`Loop run "${args.run_id}" not found`);
    }
    if (run.status !== 'running') {
      return {
        run_id: run.runId,
        action: 'abort',
        already_terminal: true,
        state: run.state,
        status: run.status,
        dlq_id: run.dlqId,
      };
    }

    const contract = JSON.parse(run.contractJson) as NormalizedAdmissionContract;
    const session = this.sessions.get(run.runId);
    const bestTreeSha = run.bestTreeSha ?? run.currentTreeSha ?? run.baseSha ?? '';

    return this.terminateNonConvergedRun({
      store,
      dlq,
      run,
      contract,
      bestTreeSha,
      bestVector: session?.bestVector ?? null,
      terminalState: 'ABORT_ROLLBACK',
      reasonCode: 'MANUAL_ABORT',
      rootBlocker: args.reason ?? 'Aborted explicitly by caller',
      iteration: run.iteration,
    });
  }
}
