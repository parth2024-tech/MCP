"use strict";
var __importDefault = (this && this.__importDefault) || function (mod) {
    return (mod && mod.__esModule) ? mod : { "default": mod };
};
Object.defineProperty(exports, "__esModule", { value: true });
exports.reconcileOrphanedLoops = reconcileOrphanedLoops;
const child_process_1 = require("child_process");
const fs_1 = __importDefault(require("fs"));
const util_1 = require("util");
const worktree_manager_1 = require("../worktree-manager");
const worktree_sandbox_1 = require("./worktree-sandbox");
const execFileAsync = (0, util_1.promisify)(child_process_1.execFile);
const SAFE_RESUMABLE_STATES = new Set(['GROUND_CONTEXT', 'PLAN']);
function parseRepoPathFromContract(contractJson) {
    try {
        const parsed = JSON.parse(contractJson);
        return typeof parsed.repoPath === 'string' && parsed.repoPath.length > 0 ? parsed.repoPath : null;
    }
    catch {
        return null;
    }
}
async function releaseLocksForRun(orchestrationDb, runId, worktreePath) {
    if (!orchestrationDb)
        return 0;
    const db = orchestrationDb.getDB();
    let matchedPaths = [];
    try {
        const byTask = db
            .prepare('SELECT file_path FROM file_locks WHERE task_id = ?')
            .all(runId);
        matchedPaths.push(...byTask.map((r) => r.file_path));
        if (worktreePath) {
            const prefix = `${worktreePath.replace(/\\/g, '/')}%`;
            const byPath = db
                .prepare('SELECT file_path FROM file_locks WHERE file_path LIKE ?')
                .all(prefix);
            matchedPaths.push(...byPath.map((r) => r.file_path));
        }
    }
    catch {
        // file_locks table may not exist in standalone unit DBs
        return 0;
    }
    const uniquePaths = Array.from(new Set(matchedPaths));
    if (uniquePaths.length === 0)
        return 0;
    let released = 0;
    const delStmt = db.prepare('DELETE FROM file_locks WHERE file_path = ?');
    for (const fp of uniquePaths) {
        const res = delStmt.run(fp);
        released += res.changes;
    }
    if (orchestrationDb.isRedisAvailable &&
        orchestrationDb.isRedisAvailable() &&
        orchestrationDb.getRedisClient) {
        try {
            const redis = orchestrationDb.getRedisClient();
            const keys = uniquePaths.map((p) => `ase:lock:${p}`);
            if (keys.length > 0) {
                await redis.del(...keys);
            }
        }
        catch {
            // Redis best-effort cleanup on recovery
        }
    }
    return released;
}
async function safeDeleteDanglingBranch(repoPath, branchName) {
    if (!branchName || !branchName.startsWith('loop/'))
        return;
    try {
        await execFileAsync('git', ['branch', '-D', branchName], {
            cwd: repoPath,
            env: { ...process.env, LC_ALL: 'C' },
        });
    }
    catch {
        // Branch already deleted or never created
    }
}
async function reconcileOrphanedLoops(options) {
    const now = options.nowMs ?? Date.now();
    const runningRuns = options.store.listRunningRuns();
    const actions = [];
    const prunedRepos = new Set();
    for (const run of runningRuns) {
        const repoPath = parseRepoPathFromContract(run.contractJson) ?? process.cwd();
        const worktreeExists = Boolean(run.worktreePath && fs_1.default.existsSync(run.worktreePath));
        const locksReleased = await releaseLocksForRun(options.orchestrationDb, run.runId, run.worktreePath);
        const lastVerifiedTree = run.bestTreeSha ?? run.baseSha;
        const canResume = !options.forceAbortAll &&
            worktreeExists &&
            now < run.deadlineAt &&
            SAFE_RESUMABLE_STATES.has(run.state) &&
            Boolean(lastVerifiedTree);
        if (canResume && run.worktreePath && lastVerifiedTree) {
            await worktree_sandbox_1.WorktreeSandbox.rollbackToTree(run.worktreePath, lastVerifiedTree);
            options.store.transitionState({
                runId: run.runId,
                toState: 'PLAN',
                currentTreeSha: lastVerifiedTree,
                terminationReason: null,
                recoveryTransition: true,
                nowMs: now,
            });
            actions.push({
                runId: run.runId,
                previousState: run.state,
                action: 'resumed',
                worktreeCleaned: false,
                locksReleased,
                dlqId: null,
                reason: `CRASH_RECOVERY_RESUMED from ${run.state} to PLAN using tree ${lastVerifiedTree}`,
            });
            continue;
        }
        let worktreeCleaned = false;
        if (worktreeExists && run.worktreePath) {
            try {
                if (lastVerifiedTree) {
                    await worktree_sandbox_1.WorktreeSandbox.rollbackToTree(run.worktreePath, lastVerifiedTree);
                }
                await worktree_sandbox_1.WorktreeSandbox.cleanupSandbox({
                    repoPath,
                    worktreePath: run.worktreePath,
                });
                worktreeCleaned = true;
            }
            catch {
                worktreeCleaned = false;
            }
        }
        else if (fs_1.default.existsSync(repoPath)) {
            if (!prunedRepos.has(repoPath)) {
                try {
                    await worktree_manager_1.WorktreeManager.pruneWorktrees(repoPath);
                    prunedRepos.add(repoPath);
                }
                catch {
                    // Ignore non-git paths in tests
                }
            }
            await safeDeleteDanglingBranch(repoPath, run.branchName);
            worktreeCleaned = true;
        }
        const reason = now >= run.deadlineAt
            ? `CRASH_RECOVERY_ABORT: wall-clock deadline expired while stuck in ${run.state}`
            : `CRASH_RECOVERY_ABORT: orphaned running loop detected in non-resumable state ${run.state}`;
        let dlqId = null;
        if (options.dlq) {
            const ledger = options.store.getFailureLedger(run.runId);
            dlqId = options.dlq.enqueueLoopHandoff({
                runId: run.runId,
                reasonCode: 'CRASH_RECOVERY_ABORT',
                message: reason,
                fingerprint: `loop-crash-${run.runId.slice(0, 12)}-${run.state}`,
                handoff: {
                    runId: run.runId,
                    profile: run.profile,
                    goal: run.goal,
                    crashedState: run.state,
                    iteration: run.iteration,
                    bestTreeSha: run.bestTreeSha,
                    failureLedger: ledger,
                    missingHumanDecision: 'Inspect orphaned run failure ledger and re-admit cleanly.',
                },
            });
        }
        options.store.transitionState({
            runId: run.runId,
            toState: 'ABORT_ROLLBACK',
            currentTreeSha: lastVerifiedTree ?? run.currentTreeSha,
            terminationReason: reason,
            dlqId,
            recoveryTransition: true,
            nowMs: now,
        });
        actions.push({
            runId: run.runId,
            previousState: run.state,
            action: 'rolled_back_aborted',
            worktreeCleaned,
            locksReleased,
            dlqId,
            reason,
        });
    }
    return actions;
}
