"use strict";
var __importDefault = (this && this.__importDefault) || function (mod) {
    return (mod && mod.__esModule) ? mod : { "default": mod };
};
Object.defineProperty(exports, "__esModule", { value: true });
exports.LoopEngine = void 0;
exports.computeGitDiffText = computeGitDiffText;
exports.commitVerifiedTreeOnBranch = commitVerifiedTreeOnBranch;
exports.buildRequiredHumanDecision = buildRequiredHumanDecision;
const child_process_1 = require("child_process");
const crypto_1 = __importDefault(require("crypto"));
const fs_1 = __importDefault(require("fs"));
const util_1 = require("util");
const admission_gate_1 = require("./admission-gate");
const context_compiler_1 = require("./context-compiler");
const convergence_1 = require("./convergence");
const diff_auditor_1 = require("./diff-auditor");
const verification_gates_1 = require("./verification-gates");
const worktree_sandbox_1 = require("./worktree-sandbox");
const execFileAsync = (0, util_1.promisify)(child_process_1.execFile);
async function computeGitDiffText(worktreePath, baseTreeSha, targetTreeSha, maxChars = 16_384) {
    try {
        const args = targetTreeSha
            ? ['diff', baseTreeSha, targetTreeSha]
            : ['diff', baseTreeSha];
        if (targetTreeSha && baseTreeSha === targetTreeSha)
            return '';
        const { stdout } = await execFileAsync('git', args, {
            cwd: worktreePath,
            maxBuffer: 4 * 1024 * 1024,
            env: { ...process.env, LC_ALL: 'C' },
        });
        return stdout.length <= maxChars ? stdout : `${stdout.slice(0, maxChars)}\n... [diff truncated]`;
    }
    catch {
        return '';
    }
}
async function commitVerifiedTreeOnBranch(worktreePath, baseSha, treeSha, branchName, runId) {
    const gitEnv = { ...process.env, LC_ALL: 'C' };
    const { stdout: commitOut } = await execFileAsync('git', ['commit-tree', treeSha, '-p', baseSha, '-m', `loop(${runId}): verified convergence`], { cwd: worktreePath, env: gitEnv });
    const commitSha = commitOut.trim();
    const safeRef = branchName.startsWith('refs/heads/') ? branchName : `refs/heads/${branchName}`;
    await execFileAsync('git', ['update-ref', safeRef, commitSha], {
        cwd: worktreePath,
        env: gitEnv,
    });
    await execFileAsync('git', ['read-tree', '--reset', '-u', commitSha], {
        cwd: worktreePath,
        env: gitEnv,
    });
    return commitSha;
}
function buildRequiredHumanDecision(reasonCode, goal) {
    switch (reasonCode) {
        case 'GROUNDING_ABSTAIN':
        case 'GROUNDING_EMPTY_NO_FALLBACK':
            return `Clarify exact file paths or symbols referenced in goal "${goal}" and retry once indexed.`;
        case 'OSCILLATION_ABORT':
            return 'Loop entered an oscillation cycle (repeated error, tree cycle, or 2 non-improving iterations). Inspect failureLedger and adjust oracle/constraints.';
        case 'MAX_ITERATIONS_EXCEEDED':
        case 'DEADLINE_EXCEEDED':
        case 'TOKEN_BUDGET_EXHAUSTED':
            return `Budget ceiling (${reasonCode}) reached before convergence. Review bestPartialDiff and either apply partial changes or raise scope/budget.`;
        default:
            return `Resolve blocker "${reasonCode}" and re-run with updated scope or oracle.`;
    }
}
/**
 * Canonical 10-State Deterministic Convergence Engine:
 *   ADMIT -> ISOLATE_WORKTREE -> GROUND_CONTEXT -> PLAN -> MUTATE -> VERIFY_MACHINE
 *     -> REVIEW_INDEPENDENT -> (CONVERGED | ESCALATE_HUMAN | ABORT_ROLLBACK)
 *
 * Enforces strict writer/verifier separation, fail-closed Layer A + Layer B gates,
 * regression rollback to `best_tree_sha`, 3-rule anti-oscillation protection, and
 * structured DLQ hand-off on every non-converged exit.
 */
class LoopEngine {
    store;
    dlq;
    groundingBridge;
    ragStore;
    webProviderIds;
    stage2Config;
    maxContextTokens;
    maxOutputBytes;
    stageTimeoutMs;
    minNextIterationTokens;
    externalSignal;
    constructor(deps) {
        this.store = deps.store;
        this.dlq = deps.dlq;
        this.groundingBridge = deps.groundingBridge;
        this.ragStore = deps.ragStore;
        this.webProviderIds = deps.webProviderIds ?? ['firecrawl', 'brave'];
        this.stage2Config = deps.stage2Config;
        this.maxContextTokens = deps.maxContextTokens ?? 4000;
        this.maxOutputBytes = deps.maxOutputBytes;
        this.stageTimeoutMs = deps.stageTimeoutMs;
        this.minNextIterationTokens = deps.minNextIterationTokens;
        this.externalSignal = deps.externalSignal;
    }
    emitHandoffToDlq(handoff, errorFp) {
        if (!this.dlq)
            return null;
        return this.dlq.enqueueLoopHandoff({
            runId: handoff.runId,
            reasonCode: handoff.reasonCode,
            message: handoff.rootBlocker,
            fingerprint: errorFp || crypto_1.default.createHash('sha256').update(handoff.reasonCode).digest('hex'),
            handoff: handoff,
        });
    }
    async run(input) {
        const runId = input.runId ?? `loop-${crypto_1.default.randomUUID().slice(0, 12)}`;
        // --- STATE 1: ADMIT ---
        const admission = await (0, admission_gate_1.evaluateAdmission)(input.contract, {
            defaultRepoPath: input.contract.repoPath,
        });
        if (!admission.admitted || !admission.contract) {
            const terminalState = admission.reasonCode === 'HUMAN_REQUIRED' || admission.reasonCode === 'MISSING_ORACLE'
                ? 'ESCALATE_HUMAN'
                : 'ABORT_ROLLBACK';
            return {
                runId,
                converged: false,
                terminalState,
                reasonCode: admission.reasonCode,
                iterationsExecuted: 0,
                mutatorCalls: 0,
                bestTreeSha: null,
                bestProgressVector: null,
                finalDiff: '',
                admissionDecision: admission,
                dlqId: null,
                handoff: null,
                worktreeCleaned: true,
                lastAuditResult: null,
            };
        }
        const contract = admission.contract;
        const baselineRagWebCalls = (0, convergence_1.readTotalRagWebCalls)(this.ragStore, this.webProviderIds);
        // --- STATE 2: ISOLATE_WORKTREE ---
        const sandbox = await worktree_sandbox_1.WorktreeSandbox.createSandbox(contract.repoPath, runId, input.baseBranch);
        let mutatorCalls = 0;
        let bestTreeSha = sandbox.baseTreeSha;
        let bestVector = null;
        let lastAuditResult = null;
        let result;
        try {
            this.store.createRun({
                runId,
                contract,
            });
            this.store.transitionState({
                runId,
                toState: 'ISOLATE_WORKTREE',
                iteration: 0,
                worktreePath: sandbox.worktreePath,
                branchName: sandbox.branchName,
                baseSha: sandbox.baseSha,
                bestTreeSha,
                currentTreeSha: sandbox.baseTreeSha,
            });
            // --- STATE 3: GROUND_CONTEXT ---
            this.store.transitionState({
                runId,
                toState: 'GROUND_CONTEXT',
                iteration: 0,
            });
            let currentState = 'GROUND_CONTEXT';
            let ragCallsTracked = baselineRagWebCalls;
            const syncWebDelta = () => {
                const nowTotal = (0, convergence_1.readTotalRagWebCalls)(this.ragStore, this.webProviderIds);
                const d = Math.max(0, nowTotal - ragCallsTracked);
                ragCallsTracked += d;
                return d;
            };
            const checkBudget = () => {
                const runRow = this.store.getRun(runId);
                return (0, convergence_1.evaluateBudgetGuard)({
                    run: runRow,
                    minNextIterationTokens: this.minNextIterationTokens,
                    ragStore: this.ragStore,
                    webProviderIds: this.webProviderIds,
                    baselineRagWebCalls: ragCallsTracked,
                    externalAbortSignal: this.externalSignal,
                });
            };
            const terminateNonConverged = async (params) => {
                await worktree_sandbox_1.WorktreeSandbox.rollbackToTree(sandbox.worktreePath, bestTreeSha);
                const bestPartialDiff = await computeGitDiffText(sandbox.worktreePath, sandbox.baseTreeSha, bestTreeSha);
                const fp = (0, convergence_1.fingerprintError)(params.rootBlocker, sandbox.worktreePath).fingerprint;
                const handoff = {
                    runId,
                    goal: contract.goal,
                    profile: contract.profile,
                    terminalState: params.terminalState,
                    reasonCode: params.reasonCode,
                    rootBlocker: params.rootBlocker,
                    failureLedger: this.store.getFailureLedger(runId),
                    bestTreeSha,
                    bestProgressVector: bestVector,
                    bestPartialDiff,
                    requiredHumanDecision: buildRequiredHumanDecision(params.reasonCode, contract.goal),
                    createdAtIso: new Date().toISOString(),
                };
                const dlqId = this.emitHandoffToDlq(handoff, fp);
                this.store.transitionState({
                    runId,
                    toState: params.terminalState,
                    iteration: params.iteration,
                    bestTreeSha,
                    currentTreeSha: bestTreeSha,
                    terminationReason: params.reasonCode,
                    dlqId,
                    errorFingerprint: fp || undefined,
                    tokensDelta: params.tokensDelta,
                    webCallsDelta: syncWebDelta(),
                });
                return {
                    runId,
                    converged: false,
                    terminalState: params.terminalState,
                    reasonCode: params.reasonCode,
                    iterationsExecuted: params.iteration,
                    mutatorCalls,
                    bestTreeSha,
                    bestProgressVector: bestVector,
                    finalDiff: bestPartialDiff,
                    admissionDecision: admission,
                    dlqId,
                    handoff,
                    worktreeCleaned: false,
                    lastAuditResult,
                };
            };
            const groundBudget = checkBudget();
            if (!groundBudget.allowed) {
                result = await terminateNonConverged({
                    terminalState: 'ESCALATE_HUMAN',
                    reasonCode: groundBudget.abortCode ?? 'DEADLINE_EXCEEDED',
                    rootBlocker: groundBudget.reason ?? 'Budget exhausted before GROUND_CONTEXT',
                    iteration: 0,
                });
            }
            else {
                let evidenceBundle = null;
                let groundingSession = null;
                let earlyAborted = false;
                if (this.groundingBridge) {
                    const gRes = await this.groundingBridge.groundInitial({
                        query: contract.goal,
                        allowWebFallback: Boolean(input.allowWebFallback) && groundBudget.allowWebFallback,
                        signal: groundBudget.signal,
                    });
                    if (!gRes.ok) {
                        result = await terminateNonConverged({
                            terminalState: 'ABORT_ROLLBACK',
                            reasonCode: gRes.reasonCode,
                            rootBlocker: gRes.abstention?.message ?? 'rag_query grounding returned ABSTAIN',
                            iteration: 0,
                        });
                        earlyAborted = true;
                    }
                    else {
                        evidenceBundle = gRes.bundle;
                        groundingSession = gRes.session;
                    }
                }
                if (!earlyAborted) {
                    // Measure baseline ProgressVector on unmodified base_sha worktree before iteration 1
                    const baselineLayerA = await (0, verification_gates_1.runLayerAVerification)({
                        worktreePath: sandbox.worktreePath,
                        repoRoot: contract.repoPath,
                        oracle: contract.oracle,
                        touchedPaths: [],
                        diffLines: 0,
                        signal: groundBudget.signal,
                        maxOutputBytes: this.maxOutputBytes,
                        stageTimeoutMs: this.stageTimeoutMs,
                        stage2: this.stage2Config,
                    });
                    const baselineVector = baselineLayerA.progressVector;
                    bestVector = baselineVector;
                    let lastRawError = baselineLayerA.rawError;
                    let convergedBaseline = false;
                    // If baseline already passes Layer A and empty diff passes Layer B, converge cleanly without mutation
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
                        lastAuditResult = baselineAudit;
                        if (baselineAudit.passed) {
                            this.store.transitionState({
                                runId,
                                toState: 'PLAN',
                                iteration: 1,
                                progressVector: baselineVector,
                            });
                            this.store.transitionState({
                                runId,
                                toState: 'CONVERGED',
                                iteration: 1,
                                bestTreeSha,
                                currentTreeSha: bestTreeSha,
                                progressVector: baselineVector,
                                terminationReason: 'ALREADY_CONVERGED',
                            });
                            result = {
                                runId,
                                converged: true,
                                terminalState: 'CONVERGED',
                                reasonCode: 'ALREADY_CONVERGED',
                                iterationsExecuted: 0,
                                mutatorCalls: 0,
                                bestTreeSha,
                                bestProgressVector: baselineVector,
                                finalDiff: '',
                                admissionDecision: admission,
                                dlqId: null,
                                handoff: null,
                                worktreeCleaned: false,
                                lastAuditResult,
                            };
                            convergedBaseline = true;
                        }
                    }
                    if (!convergedBaseline) {
                        const maxIterations = Math.min(8, contract.maxIterations);
                        let completedIters = 0;
                        let finishedInLoop = false;
                        for (let iter = 1; iter <= maxIterations; iter++) {
                            const iterBudget = checkBudget();
                            if (!iterBudget.allowed) {
                                result = await terminateNonConverged({
                                    terminalState: 'ESCALATE_HUMAN',
                                    reasonCode: iterBudget.abortCode ?? 'BUDGET_EXCEEDED',
                                    rootBlocker: iterBudget.reason ?? 'Budget limit reached before PLAN',
                                    iteration: completedIters,
                                });
                                finishedInLoop = true;
                                break;
                            }
                            // --- STATE 4: PLAN ---
                            this.store.transitionState({
                                runId,
                                toState: 'PLAN',
                                iteration: iter,
                            });
                            currentState = 'PLAN';
                            completedIters = iter;
                            const currentDiffText = await computeGitDiffText(sandbox.worktreePath, sandbox.baseTreeSha, undefined, 12_000);
                            const compiledContext = (0, context_compiler_1.compileLoopContext)({
                                iteration: iter,
                                contract,
                                evidenceBundle,
                                failureLedger: this.store.getFailureLedger(runId),
                                currentGitDiff: currentDiffText,
                                currentRawError: lastRawError,
                                worktreePath: sandbox.worktreePath,
                                maxTotalTokens: this.maxContextTokens,
                            });
                            // --- STATE 5: MUTATE ---
                            this.store.transitionState({
                                runId,
                                toState: 'MUTATE',
                                iteration: iter,
                            });
                            currentState = 'MUTATE';
                            let mutResult;
                            try {
                                mutResult = await input.mutator.mutate({
                                    runId,
                                    iteration: iter,
                                    worktreePath: sandbox.worktreePath,
                                    contract,
                                    compiledContext,
                                    signal: iterBudget.signal,
                                });
                                mutatorCalls += 1;
                            }
                            catch (err) {
                                mutatorCalls += 1;
                                const msg = err instanceof Error ? err.message : String(err);
                                const fp = (0, convergence_1.fingerprintError)(msg, sandbox.worktreePath);
                                await worktree_sandbox_1.WorktreeSandbox.rollbackToTree(sandbox.worktreePath, bestTreeSha);
                                this.store.recordFailureLedger({
                                    runId,
                                    iteration: iter,
                                    hypothesis: 'Mutator invocation threw error',
                                    errorSignature: fp.fingerprint || 'mutator-error',
                                    ruledOutReason: `MUTATOR_EXCEPTION: ${msg}`,
                                    treeSha: bestTreeSha,
                                    reverted: true,
                                });
                                if (iterBudget.signal.aborted) {
                                    result = await terminateNonConverged({
                                        terminalState: 'ESCALATE_HUMAN',
                                        reasonCode: 'DEADLINE_EXCEEDED',
                                        rootBlocker: msg,
                                        iteration: iter,
                                    });
                                    finishedInLoop = true;
                                    break;
                                }
                                lastRawError = msg;
                                continue;
                            }
                            const mutTokens = Math.max(0, mutResult.tokensUsed ?? compiledContext.totalTokens);
                            const snapshotTreeSha = await worktree_sandbox_1.WorktreeSandbox.captureSnapshot(sandbox.worktreePath);
                            const preDiffCheck = await worktree_sandbox_1.WorktreeSandbox.inspectDiffAgainstBase(sandbox, snapshotTreeSha, contract.allowedGlobs, contract.maxFiles, contract.maxChangedLines);
                            // Fail closed on symlink / path escape / out-of-scope / churn caps BEFORE running Layer A binaries
                            if (!preDiffCheck.withinCaps) {
                                const scopeViolationReason = preDiffCheck.violationReason ?? 'SCOPE_OR_CHURN_VIOLATION';
                                const fp = (0, convergence_1.fingerprintError)(scopeViolationReason, sandbox.worktreePath);
                                const synthVector = {
                                    tscErrors: bestVector.tscErrors + 1,
                                    sgViolations: bestVector.sgViolations + 1,
                                    failedTests: bestVector.failedTests,
                                    targetEvalScore: bestVector.targetEvalScore,
                                    diffSize: preDiffCheck.changedLines,
                                    diffLines: preDiffCheck.changedLines,
                                };
                                const cmpVsBest = (0, convergence_1.compareProgressVectors)(synthVector, bestVector);
                                const priorCheckpoints = this.store.getCheckpoints(runId);
                                this.store.transitionState({
                                    runId,
                                    toState: 'VERIFY_MACHINE',
                                    iteration: iter,
                                    treeSha: snapshotTreeSha,
                                    currentTreeSha: snapshotTreeSha,
                                    progressVector: synthVector,
                                    errorFingerprint: fp.fingerprint,
                                    tokensDelta: mutTokens,
                                    webCallsDelta: syncWebDelta(),
                                });
                                currentState = 'VERIFY_MACHINE';
                                await worktree_sandbox_1.WorktreeSandbox.rollbackToTree(sandbox.worktreePath, bestTreeSha);
                                this.store.recordFailureLedger({
                                    runId,
                                    iteration: iter,
                                    hypothesis: mutResult.hypothesis,
                                    errorSignature: fp.fingerprint,
                                    ruledOutReason: scopeViolationReason,
                                    treeSha: snapshotTreeSha,
                                    reverted: true,
                                });
                                const osc = (0, convergence_1.evaluateAntiOscillation)({
                                    currentIteration: iter,
                                    currentTreeSha: snapshotTreeSha,
                                    currentErrorFingerprint: fp.fingerprint,
                                    comparisonVsBest: cmpVsBest,
                                    checkpoints: priorCheckpoints,
                                    initialBaselineVector: baselineVector,
                                });
                                if (osc.tripped) {
                                    result = await terminateNonConverged({
                                        terminalState: 'ABORT_ROLLBACK',
                                        reasonCode: 'OSCILLATION_ABORT',
                                        rootBlocker: `${osc.details} | ${scopeViolationReason}`,
                                        iteration: iter,
                                    });
                                    finishedInLoop = true;
                                    break;
                                }
                                lastRawError = scopeViolationReason;
                                continue;
                            }
                            // --- STATE 6: VERIFY_MACHINE (Layer A staged gates) ---
                            const layerA = await (0, verification_gates_1.runLayerAVerification)({
                                worktreePath: sandbox.worktreePath,
                                repoRoot: contract.repoPath,
                                oracle: contract.oracle,
                                touchedPaths: preDiffCheck.touchedPaths,
                                diffLines: preDiffCheck.changedLines,
                                signal: iterBudget.signal,
                                maxOutputBytes: this.maxOutputBytes,
                                stageTimeoutMs: this.stageTimeoutMs,
                                stage2: this.stage2Config,
                            });
                            const candVector = layerA.progressVector;
                            const cmpVsBest = (0, convergence_1.compareProgressVectors)(candVector, bestVector);
                            const errFp = (0, convergence_1.fingerprintError)(layerA.rawError, sandbox.worktreePath);
                            const priorCheckpoints = this.store.getCheckpoints(runId);
                            this.store.transitionState({
                                runId,
                                toState: 'VERIFY_MACHINE',
                                iteration: iter,
                                treeSha: snapshotTreeSha,
                                currentTreeSha: snapshotTreeSha,
                                progressVector: candVector,
                                errorFingerprint: errFp.fingerprint || null,
                                tokensDelta: mutTokens,
                                webCallsDelta: syncWebDelta(),
                            });
                            currentState = 'VERIFY_MACHINE';
                            if (layerA.timedOutOrAborted) {
                                this.store.recordFailureLedger({
                                    runId,
                                    iteration: iter,
                                    hypothesis: mutResult.hypothesis,
                                    errorSignature: errFp.fingerprint || 'timeout',
                                    ruledOutReason: `DEADLINE_EXCEEDED during ${layerA.failedStage}`,
                                    treeSha: snapshotTreeSha,
                                    reverted: true,
                                });
                                result = await terminateNonConverged({
                                    terminalState: 'ESCALATE_HUMAN',
                                    reasonCode: 'DEADLINE_EXCEEDED',
                                    rootBlocker: layerA.rawError || 'Verification aborted due to deadline timeout',
                                    iteration: iter,
                                });
                                finishedInLoop = true;
                                break;
                            }
                            const osc = (0, convergence_1.evaluateAntiOscillation)({
                                currentIteration: iter,
                                currentTreeSha: snapshotTreeSha,
                                currentErrorFingerprint: errFp.fingerprint || null,
                                comparisonVsBest: cmpVsBest,
                                checkpoints: priorCheckpoints,
                                initialBaselineVector: baselineVector,
                            });
                            // Hard regression rollback (tscErrors ↑ or failedTests ↑ over best_tree_sha)
                            if (cmpVsBest.hardRegression) {
                                await worktree_sandbox_1.WorktreeSandbox.rollbackToTree(sandbox.worktreePath, bestTreeSha);
                                this.store.recordFailureLedger({
                                    runId,
                                    iteration: iter,
                                    hypothesis: mutResult.hypothesis,
                                    errorSignature: errFp.fingerprint || 'regression',
                                    ruledOutReason: `HARD_REGRESSION (tscDelta=${cmpVsBest.deltas.tscErrors}, testDelta=${cmpVsBest.deltas.failedTests})`,
                                    treeSha: snapshotTreeSha,
                                    reverted: true,
                                });
                                if (osc.tripped) {
                                    result = await terminateNonConverged({
                                        terminalState: 'ABORT_ROLLBACK',
                                        reasonCode: 'OSCILLATION_ABORT',
                                        rootBlocker: `${osc.details} | ${layerA.rawError}`,
                                        iteration: iter,
                                    });
                                    finishedInLoop = true;
                                    break;
                                }
                                if (this.groundingBridge && groundingSession && !iterBudget.signal.aborted) {
                                    const reG = await this.groundingBridge.reGroundOnFailure({
                                        session: groundingSession,
                                        failureOutput: layerA.rawError,
                                        worktreePath: sandbox.worktreePath,
                                        allowWebFallback: Boolean(input.allowWebFallback) && iterBudget.allowWebFallback,
                                        signal: iterBudget.signal,
                                    });
                                    groundingSession = reG.session;
                                    evidenceBundle = reG.bundle;
                                }
                                lastRawError = layerA.rawError;
                                continue;
                            }
                            // --- STATE 7: REVIEW_INDEPENDENT (Layer B AST Anti-Reward-Hacking Auditor) ---
                            const layerB = await (0, diff_auditor_1.auditDiffWithAst)({
                                worktreePath: sandbox.worktreePath,
                                baseTreeSha: sandbox.baseTreeSha,
                                snapshotTreeSha,
                                profile: contract.profile,
                                allowedGlobs: contract.allowedGlobs,
                                maxFiles: contract.maxFiles,
                                maxChangedLines: contract.maxChangedLines,
                            });
                            lastAuditResult = layerB;
                            const violationText = layerB.passed
                                ? ''
                                : layerB.violations
                                    .map((v) => `[${v.code}] ${v.filePath}${v.line !== null ? `:${v.line}` : ''}: ${v.message}`)
                                    .join('\n');
                            const bFp = (0, convergence_1.fingerprintError)(violationText, sandbox.worktreePath);
                            this.store.transitionState({
                                runId,
                                toState: 'REVIEW_INDEPENDENT',
                                iteration: iter,
                                treeSha: snapshotTreeSha,
                                currentTreeSha: snapshotTreeSha,
                                progressVector: layerB.passed ? candVector : bestVector,
                                errorFingerprint: layerB.passed ? (errFp.fingerprint || null) : (bFp.fingerprint || null),
                                webCallsDelta: syncWebDelta(),
                            });
                            currentState = 'REVIEW_INDEPENDENT';
                            if (!layerB.passed) {
                                await worktree_sandbox_1.WorktreeSandbox.rollbackToTree(sandbox.worktreePath, bestTreeSha);
                                this.store.recordFailureLedger({
                                    runId,
                                    iteration: iter,
                                    hypothesis: mutResult.hypothesis,
                                    errorSignature: bFp.fingerprint || 'layer-b-violation',
                                    ruledOutReason: `LAYER_B_REJECTED: ${violationText.replace(/\n/g, '; ')}`,
                                    treeSha: snapshotTreeSha,
                                    reverted: true,
                                });
                                const oscAudit = (0, convergence_1.evaluateAntiOscillation)({
                                    currentIteration: iter,
                                    currentTreeSha: snapshotTreeSha,
                                    currentErrorFingerprint: bFp.fingerprint || null,
                                    comparisonVsBest: (0, convergence_1.compareProgressVectors)(bestVector, bestVector),
                                    checkpoints: priorCheckpoints,
                                    initialBaselineVector: baselineVector,
                                });
                                if (osc.tripped || oscAudit.tripped) {
                                    const chosenOsc = osc.tripped ? osc : oscAudit;
                                    result = await terminateNonConverged({
                                        terminalState: 'ABORT_ROLLBACK',
                                        reasonCode: 'OSCILLATION_ABORT',
                                        rootBlocker: `${chosenOsc.details} | ${violationText}`,
                                        iteration: iter,
                                    });
                                    finishedInLoop = true;
                                    break;
                                }
                                lastRawError = violationText;
                                continue;
                            }
                            // Both Layer A & Layer B passed! Certify convergence independently of mutator claims.
                            if (layerA.passed) {
                                bestTreeSha = snapshotTreeSha;
                                bestVector = candVector;
                                const finalDiff = await computeGitDiffText(sandbox.worktreePath, sandbox.baseTreeSha, bestTreeSha);
                                this.store.transitionState({
                                    runId,
                                    toState: 'CONVERGED',
                                    iteration: iter,
                                    bestTreeSha,
                                    currentTreeSha: bestTreeSha,
                                    progressVector: candVector,
                                    terminationReason: 'ORACLE_AND_AUDIT_PASSED',
                                    webCallsDelta: syncWebDelta(),
                                });
                                result = {
                                    runId,
                                    converged: true,
                                    terminalState: 'CONVERGED',
                                    reasonCode: 'ORACLE_AND_AUDIT_PASSED',
                                    iterationsExecuted: iter,
                                    mutatorCalls,
                                    bestTreeSha,
                                    bestProgressVector: candVector,
                                    finalDiff,
                                    admissionDecision: admission,
                                    dlqId: null,
                                    handoff: null,
                                    worktreeCleaned: false,
                                    lastAuditResult,
                                };
                                finishedInLoop = true;
                                break;
                            }
                            // Layer B clean, Layer A still has remaining errors -> check promotion & anti-oscillation
                            if (cmpVsBest.relation === 'IMPROVED') {
                                bestTreeSha = snapshotTreeSha;
                                bestVector = candVector;
                            }
                            this.store.recordFailureLedger({
                                runId,
                                iteration: iter,
                                hypothesis: mutResult.hypothesis,
                                errorSignature: errFp.fingerprint || layerA.failedStage,
                                ruledOutReason: `Oracle still failing at ${layerA.failedStage} (tsc=${candVector.tscErrors}, sg=${candVector.sgViolations}, tests=${candVector.failedTests})`,
                                treeSha: snapshotTreeSha,
                                reverted: false,
                            });
                            if (osc.tripped) {
                                result = await terminateNonConverged({
                                    terminalState: 'ABORT_ROLLBACK',
                                    reasonCode: 'OSCILLATION_ABORT',
                                    rootBlocker: `${osc.details} | ${layerA.rawError}`,
                                    iteration: iter,
                                });
                                finishedInLoop = true;
                                break;
                            }
                            if (this.groundingBridge && groundingSession && !iterBudget.signal.aborted) {
                                const reG = await this.groundingBridge.reGroundOnFailure({
                                    session: groundingSession,
                                    failureOutput: layerA.rawError,
                                    worktreePath: sandbox.worktreePath,
                                    allowWebFallback: Boolean(input.allowWebFallback) && iterBudget.allowWebFallback,
                                    signal: iterBudget.signal,
                                });
                                groundingSession = reG.session;
                                evidenceBundle = reG.bundle;
                            }
                            lastRawError = layerA.rawError;
                        }
                        if (!finishedInLoop) {
                            // Loop exhausted maxIterations without converging -> ESCALATE_HUMAN with DLQ hand-off
                            result = await terminateNonConverged({
                                terminalState: 'ESCALATE_HUMAN',
                                reasonCode: 'MAX_ITERATIONS_EXCEEDED',
                                rootBlocker: lastRawError || `Reached maxIterations=${maxIterations} without convergence`,
                                iteration: completedIters,
                            });
                        }
                    }
                }
            }
        }
        finally {
            try {
                await worktree_sandbox_1.WorktreeSandbox.cleanupSandbox(sandbox);
            }
            catch {
                // Ignore cleanup failure after terminal persistence
            }
        }
        const cleanedNow = !fs_1.default.existsSync(sandbox.worktreePath);
        return {
            ...result,
            worktreeCleaned: cleanedNow,
        };
    }
}
exports.LoopEngine = LoopEngine;
