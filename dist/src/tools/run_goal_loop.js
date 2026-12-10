"use strict";
var __importDefault = (this && this.__importDefault) || function (mod) {
    return (mod && mod.__esModule) ? mod : { "default": mod };
};
Object.defineProperty(exports, "__esModule", { value: true });
const child_process_1 = require("child_process");
const crypto_1 = __importDefault(require("crypto"));
const fs_1 = __importDefault(require("fs"));
const path_1 = __importDefault(require("path"));
const util_1 = require("util");
const zod_1 = require("zod");
const rag_config_1 = require("../config/rag-config");
const BaseTool_1 = require("../core/BaseTool");
const dead_letter_queue_1 = require("../services/dead-letter-queue");
const admission_gate_1 = require("../services/loop/admission-gate");
const context_compiler_1 = require("../services/loop/context-compiler");
const convergence_1 = require("../services/loop/convergence");
const diff_auditor_1 = require("../services/loop/diff-auditor");
const grounding_bridge_1 = require("../services/loop/grounding-bridge");
const loop_engine_1 = require("../services/loop/loop-engine");
const loop_store_1 = require("../services/loop/loop-store");
const verification_gates_1 = require("../services/loop/verification-gates");
const worktree_sandbox_1 = require("../services/loop/worktree-sandbox");
const context_packer_1 = require("../services/rag/context-packer");
const hybrid_retriever_1 = require("../services/rag/hybrid-retriever");
const pinned_embedder_adapter_1 = require("../services/rag/pinned-embedder-adapter");
const rag_store_1 = require("../services/rag/rag-store");
const web_providers_1 = require("../services/rag/web-providers");
const execFileAsync = (0, util_1.promisify)(child_process_1.execFile);
const { getRepoRoot } = require('../utils/ase-home');
const { logger } = require('../utils/logger');
const OracleSchema = zod_1.z.object({
    test_command: zod_1.z.string().trim().min(1).optional(),
    tsc: zod_1.z.boolean().optional(),
    sg_scan: zod_1.z.boolean().optional(),
    eval_threshold: zod_1.z
        .object({
        metric: zod_1.z.string().trim().min(1),
        min_value: zod_1.z.number(),
    })
        .optional(),
    custom_command: zod_1.z.string().trim().min(1).optional(),
});
const StartActionSchema = zod_1.z.object({
    action: zod_1.z.literal('start'),
    goal: zod_1.z.string().trim().min(5).max(4000).describe('Concrete verifiable convergence goal'),
    profile: zod_1.z.enum(['code-fix', 'refactor', 'eval-regression']).optional().default('code-fix'),
    repo_path: zod_1.z.string().trim().min(1).optional().describe('Git repository root (defaults to current ASE repo root)'),
    oracle: OracleSchema.describe('Objective machine verification oracle'),
    allowed_globs: zod_1.z.array(zod_1.z.string().trim().min(1)).min(1).describe('Repo-relative writable path globs'),
    max_files: zod_1.z.number().int().min(1).max(50).optional(),
    max_changed_lines: zod_1.z.number().int().min(1).max(5000).optional(),
    max_iterations: zod_1.z.number().int().min(1).max(8).optional().describe('Hard iteration ceiling (<= 8)'),
    deadline_ms: zod_1.z.number().int().min(1000).max(3_600_000).optional(),
    token_budget: zod_1.z.number().int().min(1000).max(500_000).optional(),
    web_calls_cap: zod_1.z.number().int().min(0).max(20).optional(),
    allow_web_fallback: zod_1.z.boolean().optional().default(false),
    base_branch: zod_1.z.string().trim().min(1).optional(),
});
const StepActionSchema = zod_1.z.object({
    action: zod_1.z.literal('step'),
    run_id: zod_1.z.string().trim().min(1).describe('Run ID returned by action: "start"'),
    hypothesis: zod_1.z.string().trim().min(3).max(1000).describe('Hypothesis tested by this mutation step inside worktree_path'),
    tokens_used: zod_1.z.number().int().min(0).max(500_000).optional(),
    summary: zod_1.z.string().max(2000).optional(),
    self_claimed_done: zod_1.z.boolean().optional().describe('Advisory only; independent Layer A/B gates certify CONVERGED'),
});
const AbortActionSchema = zod_1.z.object({
    action: zod_1.z.literal('abort'),
    run_id: zod_1.z.string().trim().min(1).describe('Run ID to abort and clean up'),
    reason: zod_1.z.string().max(500).optional(),
});
const RunGoalLoopSchema = zod_1.z.discriminatedUnion('action', [
    StartActionSchema,
    StepActionSchema,
    AbortActionSchema,
]);
function parseVectorJson(raw) {
    if (!raw)
        return null;
    try {
        const p = JSON.parse(raw);
        if (typeof p.tscErrors === 'number' &&
            typeof p.sgViolations === 'number' &&
            typeof p.failedTests === 'number') {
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
    }
    catch {
        return null;
    }
}
async function resolveTreeShaFromCommit(worktreePath, commitSha) {
    const { stdout } = await execFileAsync('git', ['rev-parse', `${commitSha}^{tree}`], {
        cwd: worktreePath,
        env: { LC_ALL: 'C', PATH: '/usr/bin:/bin:/usr/local/bin' },
    });
    return stdout.trim();
}
class RunGoalLoopTool extends BaseTool_1.BaseTool {
    name = 'run_goal_loop';
    description = 'Canonical step-driven 10-state FSM convergence runtime (action: start | step | abort). External agents mutate strictly inside isolated worktree_path while server owns ADMIT, GROUND_CONTEXT, 4-slot PLAN context compilation, Layer A verification, Babel AST Layer B anti-reward-hacking audit, regression rollback, oscillation breaking, and DLQ hand-off.';
    schema = RunGoalLoopSchema;
    sessions = new Map();
    ragStores = new Map();
    embedderPromise = null;
    localDlq = null;
    packer = new context_packer_1.ContextPacker();
    resolveLoopStore(context) {
        if (context.container.has('LoopStore')) {
            return context.container.resolve('LoopStore');
        }
        const orchDb = context.container.resolve('OrchestrationDB');
        const store = new loop_store_1.LoopStore(orchDb.getDB());
        context.container.register('LoopStore', store);
        return store;
    }
    resolveDlq(context) {
        if (context.container.has('DeadLetterQueue')) {
            return context.container.resolve('DeadLetterQueue');
        }
        if (!this.localDlq) {
            this.localDlq = new dead_letter_queue_1.DeadLetterQueue();
        }
        return this.localDlq;
    }
    async getEmbedder(context) {
        if (context.container.has('RagEmbedder')) {
            return context.container.resolve('RagEmbedder');
        }
        if (!this.embedderPromise) {
            this.embedderPromise = (0, pinned_embedder_adapter_1.createPinnedEmbeddingProvider)();
        }
        return this.embedderPromise;
    }
    resolveRagResources(context, targetRepoPath, allowWebFallback) {
        let ragStore = null;
        if (context.container.has('RagStore')) {
            ragStore = context.container.resolve('RagStore');
        }
        else {
            const cfg = (0, rag_config_1.getRagRuntimeConfig)();
            const aseRoot = getRepoRoot();
            const sameRepoAsServer = path_1.default.resolve(targetRepoPath) === path_1.default.resolve(aseRoot);
            const dbToUse = fs_1.default.existsSync(cfg.aseHomeDbPath)
                ? cfg.aseHomeDbPath
                : sameRepoAsServer && fs_1.default.existsSync(cfg.defaultDbPath)
                    ? cfg.defaultDbPath
                    : null;
            if (dbToUse) {
                ragStore = this.ragStores.get(dbToUse) ?? null;
                if (!ragStore) {
                    ragStore = new rag_store_1.RagStore(dbToUse);
                    this.ragStores.set(dbToUse, ragStore);
                }
                // Guard against matching ASE's own ~/.local/state/ase/rag.db against unrelated external/temp repos
                if (!sameRepoAsServer &&
                    ragStore.hasIndexedInCodeOrDocs('ase-mcp-server') &&
                    !fs_1.default.existsSync(path_1.default.join(targetRepoPath, 'ase-mcp-server.ts'))) {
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
                webFetcher: context.container.resolve('WebFetcherProvider'),
            };
        }
        const cfg = (0, rag_config_1.getRagRuntimeConfig)();
        if (cfg.braveApiKey) {
            return { ragStore, webFetcher: new web_providers_1.BraveFetchProvider({ store: ragStore, apiKey: cfg.braveApiKey }) };
        }
        if (cfg.firecrawlApiKey) {
            return { ragStore, webFetcher: new web_providers_1.FirecrawlProvider({ store: ragStore, apiKey: cfg.firecrawlApiKey }) };
        }
        return { ragStore };
    }
    async buildGroundingBridge(context, targetRepoPath, allowWebFallback) {
        if (context.container.has('LoopGroundingBridge')) {
            const bridge = context.container.resolve('LoopGroundingBridge');
            const ragStore = context.container.has('RagStore')
                ? context.container.resolve('RagStore')
                : null;
            return { bridge, ragStore };
        }
        const { ragStore, webFetcher } = this.resolveRagResources(context, targetRepoPath, allowWebFallback);
        if (!ragStore) {
            return { bridge: null, ragStore: null };
        }
        if (context.container.has('HybridRetriever')) {
            const retriever = context.container.resolve('HybridRetriever');
            return {
                bridge: new grounding_bridge_1.LoopGroundingBridge({ store: ragStore, retriever, packer: this.packer }),
                ragStore,
            };
        }
        const embedder = await this.getEmbedder(context);
        ragStore.verifyOrInitModelMeta(embedder.pin);
        const retriever = new hybrid_retriever_1.HybridRetriever(ragStore, embedder, new hybrid_retriever_1.NoopReranker(), {}, webFetcher);
        return {
            bridge: new grounding_bridge_1.LoopGroundingBridge({ store: ragStore, retriever, packer: this.packer }),
            ragStore,
        };
    }
    async terminateNonConvergedRun(params) {
        const wt = params.run.worktreePath;
        let bestPartialDiff = '';
        if (wt && fs_1.default.existsSync(wt)) {
            try {
                await worktree_sandbox_1.WorktreeSandbox.rollbackToTree(wt, params.bestTreeSha);
                const baseTree = params.run.baseSha ? await resolveTreeShaFromCommit(wt, params.run.baseSha) : params.bestTreeSha;
                bestPartialDiff = await (0, loop_engine_1.computeGitDiffText)(wt, baseTree, params.bestTreeSha);
            }
            catch {
                bestPartialDiff = '';
            }
        }
        const fp = (0, convergence_1.fingerprintError)(params.rootBlocker, wt ?? undefined).fingerprint;
        const handoff = {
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
            requiredHumanDecision: (0, loop_engine_1.buildRequiredHumanDecision)(params.reasonCode, params.contract.goal),
            createdAtIso: new Date().toISOString(),
        };
        const dlqId = params.dlq.enqueueLoopHandoff({
            runId: handoff.runId,
            reasonCode: handoff.reasonCode,
            message: handoff.rootBlocker,
            fingerprint: fp || crypto_1.default.createHash('sha256').update(handoff.reasonCode).digest('hex'),
            handoff: handoff,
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
            await worktree_sandbox_1.WorktreeSandbox.cleanupSandbox({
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
            worktree_cleaned: wt ? !fs_1.default.existsSync(wt) : true,
        };
    }
    async execute(args, context) {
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
    async handleStart(args, context, store, dlq) {
        const defaultRepoRoot = getRepoRoot();
        const targetRepo = args.repo_path ? path_1.default.resolve(args.repo_path) : defaultRepoRoot;
        const oracle = {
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
        const { bridge, ragStore } = await this.buildGroundingBridge(context, targetRepo, args.allow_web_fallback);
        let initialGroundOutcome = null;
        const groundingEvaluator = bridge
            ? async (goal) => {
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
        const admission = await (0, admission_gate_1.evaluateAdmission)({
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
        }, {
            defaultRepoPath: defaultRepoRoot,
            groundingEvaluator,
        });
        if (!admission.admitted || !admission.contract) {
            return {
                run_id: null,
                action: 'start',
                admitted: false,
                converged: false,
                state: admission.reasonCode === 'HUMAN_REQUIRED' || admission.reasonCode === 'MISSING_ORACLE'
                    ? 'ESCALATE_HUMAN'
                    : 'ABORT_ROLLBACK',
                reason_code: admission.reasonCode,
                message: admission.message,
                missing_entities: admission.missingEntities ?? [],
                worktrees_created: 0,
            };
        }
        const contract = admission.contract;
        const runId = `loop-${crypto_1.default.randomUUID().slice(0, 12)}`;
        const baselineRagCalls = (0, convergence_1.readTotalRagWebCalls)(ragStore ?? undefined, ['firecrawl', 'brave']);
        // 2. ISOLATE_WORKTREE
        const sandbox = await worktree_sandbox_1.WorktreeSandbox.createSandbox(contract.repoPath, runId, args.base_branch);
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
            const groundOut = initialGroundOutcome;
            if (groundOut && !groundOut.ok) {
                const runNow = store.getRun(runId);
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
            const baselineLayerA = await (0, verification_gates_1.runLayerAVerification)({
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
                const baselineAudit = await (0, diff_auditor_1.auditDiffWithAst)({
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
            const baselineFp = (0, convergence_1.fingerprintError)(baselineLayerA.rawError, sandbox.worktreePath);
            const planRun = store.transitionState({
                runId,
                toState: 'PLAN',
                iteration: 1,
                progressVector: baselineVector,
                errorFingerprint: baselineFp.fingerprint || null,
            });
            const compiled = (0, context_compiler_1.compileLoopContext)({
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
        }
        catch (err) {
            await worktree_sandbox_1.WorktreeSandbox.cleanupSandbox(sandbox).catch(() => { });
            throw err;
        }
    }
    async handleStep(args, context, store, dlq) {
        const run = store.getRun(args.run_id);
        if (!run) {
            throw new Error(`Loop run "${args.run_id}" not found`);
        }
        if (run.status !== 'running' || run.state !== 'PLAN') {
            throw new Error(`Loop run "${args.run_id}" is not awaiting PLAN mutation step (status=${run.status}, state=${run.state})`);
        }
        if (!run.worktreePath || !run.branchName || !run.baseSha) {
            throw new Error(`Loop run "${args.run_id}" is missing isolated worktree metadata`);
        }
        const contract = JSON.parse(run.contractJson);
        const { bridge, ragStore } = await this.buildGroundingBridge(context, contract.repoPath, false);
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
                ragCallsTracked: (0, convergence_1.readTotalRagWebCalls)(ragStore ?? undefined, ['firecrawl', 'brave']),
                allowWebFallback: false,
            };
            this.sessions.set(run.runId, session);
        }
        const syncWebDelta = () => {
            const cur = (0, convergence_1.readTotalRagWebCalls)(ragStore ?? undefined, ['firecrawl', 'brave']);
            const d = Math.max(0, cur - session.ragCallsTracked);
            session.ragCallsTracked += d;
            return d;
        };
        const iter = Math.max(1, run.iteration);
        const bestTreeSha = run.bestTreeSha ?? session.baseTreeSha;
        const budget = (0, convergence_1.evaluateBudgetGuard)({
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
        const snapshotTreeSha = await worktree_sandbox_1.WorktreeSandbox.captureSnapshot(run.worktreePath);
        const preDiffCheck = await worktree_sandbox_1.WorktreeSandbox.inspectDiffAgainstBase({ worktreePath: run.worktreePath, baseTreeSha: session.baseTreeSha }, snapshotTreeSha, contract.allowedGlobs, contract.maxFiles, contract.maxChangedLines);
        if (!preDiffCheck.withinCaps) {
            const scopeReason = preDiffCheck.violationReason ?? 'SCOPE_OR_CHURN_VIOLATION';
            const fp = (0, convergence_1.fingerprintError)(scopeReason, run.worktreePath);
            const synthVec = {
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
            await worktree_sandbox_1.WorktreeSandbox.rollbackToTree(run.worktreePath, bestTreeSha);
            store.recordFailureLedger({
                runId: run.runId,
                iteration: iter,
                hypothesis: args.hypothesis,
                errorSignature: fp.fingerprint,
                ruledOutReason: scopeReason,
                treeSha: snapshotTreeSha,
                reverted: true,
            });
            const osc = (0, convergence_1.evaluateAntiOscillation)({
                currentIteration: iter,
                currentTreeSha: snapshotTreeSha,
                currentErrorFingerprint: fp.fingerprint,
                comparisonVsBest: (0, convergence_1.compareProgressVectors)(synthVec, session.bestVector),
                checkpoints: priorCheckpoints,
                initialBaselineVector: session.baselineVector,
            });
            if (osc.tripped || iter >= budget.effectiveMaxIterations) {
                return this.terminateNonConvergedRun({
                    store,
                    dlq,
                    run: store.getRun(run.runId),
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
        const layerA = await (0, verification_gates_1.runLayerAVerification)({
            worktreePath: run.worktreePath,
            repoRoot: contract.repoPath,
            oracle: contract.oracle,
            touchedPaths: preDiffCheck.touchedPaths,
            diffLines: preDiffCheck.changedLines,
            signal: budget.signal,
        });
        const candVec = layerA.progressVector;
        const cmpVsBest = (0, convergence_1.compareProgressVectors)(candVec, session.bestVector);
        const errFp = (0, convergence_1.fingerprintError)(layerA.rawError, run.worktreePath);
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
                run: store.getRun(run.runId),
                contract,
                bestTreeSha,
                bestVector: session.bestVector,
                terminalState: 'ESCALATE_HUMAN',
                reasonCode: 'DEADLINE_EXCEEDED',
                rootBlocker: layerA.rawError || 'Deadline expired during verification',
                iteration: iter,
            });
        }
        const osc = (0, convergence_1.evaluateAntiOscillation)({
            currentIteration: iter,
            currentTreeSha: snapshotTreeSha,
            currentErrorFingerprint: errFp.fingerprint || null,
            comparisonVsBest: cmpVsBest,
            checkpoints: priorCheckpoints,
            initialBaselineVector: session.baselineVector,
        });
        if (cmpVsBest.hardRegression) {
            await worktree_sandbox_1.WorktreeSandbox.rollbackToTree(run.worktreePath, bestTreeSha);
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
                    run: store.getRun(run.runId),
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
        const layerB = await (0, diff_auditor_1.auditDiffWithAst)({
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
        const bFp = (0, convergence_1.fingerprintError)(violationText, run.worktreePath);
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
            await worktree_sandbox_1.WorktreeSandbox.rollbackToTree(run.worktreePath, bestTreeSha);
            store.recordFailureLedger({
                runId: run.runId,
                iteration: iter,
                hypothesis: args.hypothesis,
                errorSignature: bFp.fingerprint || 'layer-b-violation',
                ruledOutReason: `REVIEW_REJECTED: ${violationText.replace(/\n/g, '; ')}`,
                treeSha: snapshotTreeSha,
                reverted: true,
            });
            const oscAudit = (0, convergence_1.evaluateAntiOscillation)({
                currentIteration: iter,
                currentTreeSha: snapshotTreeSha,
                currentErrorFingerprint: bFp.fingerprint || null,
                comparisonVsBest: (0, convergence_1.compareProgressVectors)(session.bestVector, session.bestVector),
                checkpoints: priorCheckpoints,
                initialBaselineVector: session.baselineVector,
            });
            if (osc.tripped || oscAudit.tripped || iter >= budget.effectiveMaxIterations) {
                const trippedOsc = osc.tripped ? osc : oscAudit;
                const isOsc = osc.tripped || oscAudit.tripped;
                return this.terminateNonConvergedRun({
                    store,
                    dlq,
                    run: store.getRun(run.runId),
                    contract,
                    bestTreeSha,
                    bestVector: session.bestVector,
                    terminalState: isOsc ? 'ABORT_ROLLBACK' : 'ESCALATE_HUMAN',
                    reasonCode: isOsc ? 'OSCILLATION_ABORT' : 'MAX_ITERATIONS_EXCEEDED',
                    rootBlocker: isOsc ? `${trippedOsc.details} | ${violationText}` : violationText,
                    iteration: iter,
                });
            }
            return this.advanceToNextPlan(store, run.runId, iter + 1, contract, session, bestTreeSha, violationText, true, layerB.violations);
        }
        // 7. CONVERGED: Preserve verified output (branch commit + worktree + patch)
        if (layerA.passed) {
            const convergedCommitSha = await (0, loop_engine_1.commitVerifiedTreeOnBranch)(run.worktreePath, run.baseSha, snapshotTreeSha, run.branchName, run.runId);
            const unifiedPatch = await (0, loop_engine_1.computeGitDiffText)(run.worktreePath, session.baseTreeSha, snapshotTreeSha, 32_768);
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
                run: store.getRun(run.runId),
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
        return this.advanceToNextPlan(store, run.runId, iter + 1, contract, session, nextBestTree, layerA.rawError, false);
    }
    async advanceToNextPlan(store, runId, nextIter, contract, session, bestTreeSha, rawError, reverted, reviewViolations = []) {
        session.lastRawError = rawError;
        const updatedRun = store.transitionState({
            runId,
            toState: 'PLAN',
            iteration: nextIter,
            bestTreeSha,
            currentTreeSha: bestTreeSha,
        });
        const wt = updatedRun.worktreePath;
        const currentDiff = await (0, loop_engine_1.computeGitDiffText)(wt, session.baseTreeSha, bestTreeSha, 12_000);
        const compiled = (0, context_compiler_1.compileLoopContext)({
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
    async handleAbort(args, store, dlq) {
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
        const contract = JSON.parse(run.contractJson);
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
exports.default = RunGoalLoopTool;
