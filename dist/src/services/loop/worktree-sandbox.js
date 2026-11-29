"use strict";
var __importDefault = (this && this.__importDefault) || function (mod) {
    return (mod && mod.__esModule) ? mod : { "default": mod };
};
Object.defineProperty(exports, "__esModule", { value: true });
exports.WorktreeSandbox = void 0;
exports.globToRegExp = globToRegExp;
exports.matchesAnyGlob = matchesAnyGlob;
const child_process_1 = require("child_process");
const crypto_1 = __importDefault(require("crypto"));
const fs_1 = __importDefault(require("fs"));
const os_1 = __importDefault(require("os"));
const path_1 = __importDefault(require("path"));
const util_1 = require("util");
const worktree_manager_1 = require("../worktree-manager");
const execFileAsync = (0, util_1.promisify)(child_process_1.execFile);
async function runGit(args, cwd, extraEnv) {
    try {
        const { stdout, stderr } = await execFileAsync('git', args, {
            cwd,
            maxBuffer: 10 * 1024 * 1024,
            env: { ...process.env, LC_ALL: 'C', ...(extraEnv ?? {}) },
        });
        return { stdout: stdout.trimEnd(), stderr: stderr.trimEnd() };
    }
    catch (err) {
        const msg = err && typeof err === 'object' && 'stderr' in err && typeof err.stderr === 'string'
            ? err.stderr.trim()
            : err instanceof Error
                ? err.message
                : String(err);
        throw new Error(`git ${args.join(' ')} failed: ${msg}`);
    }
}
function globToRegExp(glob) {
    const norm = glob.trim().replace(/\\/g, '/').replace(/^\.\//, '');
    let regexStr = '^';
    let i = 0;
    while (i < norm.length) {
        if (norm[i] === '*' && norm[i + 1] === '*') {
            if (norm[i + 2] === '/') {
                regexStr += '(?:.*/)?';
                i += 3;
            }
            else {
                regexStr += '.*';
                i += 2;
            }
            continue;
        }
        if (norm[i] === '*') {
            regexStr += '[^/]*';
            i += 1;
            continue;
        }
        if (norm[i] === '?') {
            regexStr += '[^/]';
            i += 1;
            continue;
        }
        regexStr += norm[i].replace(/[.+^${}()|[\]\\]/g, '\\$&');
        i += 1;
    }
    regexStr += '$';
    return new RegExp(regexStr);
}
function matchesAnyGlob(relPath, globs) {
    const norm = relPath.replace(/\\/g, '/').replace(/^\.\//, '');
    return globs.some((g) => globToRegExp(g).test(norm));
}
function checkRealpathContainment(worktreeRoot, relPath) {
    const realRoot = fs_1.default.realpathSync(worktreeRoot);
    const normRel = relPath.replace(/\\/g, '/');
    const absCandidate = path_1.default.resolve(worktreeRoot, normRel);
    const relBack = path_1.default.relative(worktreeRoot, absCandidate);
    if (relBack.startsWith('..') || path_1.default.isAbsolute(relBack)) {
        return { escaped: true, isSymlink: false };
    }
    // Walk segments inside worktree checking symlinks (including dangling) and resolved realpaths
    const segments = normRel.split('/').filter(Boolean);
    let cur = worktreeRoot;
    for (const seg of segments) {
        cur = path_1.default.join(cur, seg);
        let st;
        try {
            st = fs_1.default.lstatSync(cur);
        }
        catch {
            break;
        }
        if (st.isSymbolicLink()) {
            let targetReal;
            try {
                targetReal = fs_1.default.realpathSync(cur);
            }
            catch {
                const rawTarget = fs_1.default.readlinkSync(cur);
                targetReal = path_1.default.resolve(path_1.default.dirname(cur), rawTarget);
            }
            const outsideRoot = targetReal !== realRoot && !targetReal.startsWith(realRoot + path_1.default.sep);
            return { escaped: outsideRoot, isSymlink: true };
        }
        const realCur = fs_1.default.realpathSync(cur);
        if (realCur !== realRoot && !realCur.startsWith(realRoot + path_1.default.sep)) {
            return { escaped: true, isSymlink: false };
        }
    }
    return { escaped: false, isSymlink: false };
}
class WorktreeSandbox {
    static async createSandbox(repoPath, runId, baseBranch) {
        const repoRoot = await worktree_manager_1.WorktreeManager.getRepoRoot(repoPath);
        const safeRun = runId.replace(/[^a-zA-Z0-9_-]/g, '-').slice(0, 36);
        const branchName = `loop/${safeRun}`;
        const created = await worktree_manager_1.WorktreeManager.createWorktree({
            repoPath: repoRoot,
            branch: branchName,
            baseBranch,
        });
        const { stdout: treeOut } = await runGit(['rev-parse', `${created.head}^{tree}`], created.worktreePath);
        return {
            runId,
            repoPath: repoRoot,
            worktreePath: created.worktreePath,
            branchName: created.branch,
            baseSha: created.head,
            baseTreeSha: treeOut.trim(),
        };
    }
    /**
     * Captures full working-tree snapshot (tracked edits + untracked files) via ephemeral GIT_INDEX_FILE
     * without mutating the worktree's real staging index.
     */
    static async captureSnapshot(worktreePath) {
        const tmpIdx = path_1.default.join(os_1.default.tmpdir(), `ase-loop-idx-${crypto_1.default.randomUUID()}`);
        try {
            const env = { GIT_INDEX_FILE: tmpIdx };
            await runGit(['add', '-A'], worktreePath, env);
            const { stdout } = await runGit(['write-tree'], worktreePath, env);
            return stdout.trim();
        }
        finally {
            try {
                fs_1.default.rmSync(tmpIdx, { force: true });
            }
            catch {
                // Ignore cleanup noise
            }
            try {
                fs_1.default.rmSync(`${tmpIdx}.lock`, { force: true });
            }
            catch {
                // Ignore cleanup noise
            }
        }
    }
    static async inspectDiffAgainstBase(sandbox, snapshotTreeSha, allowedGlobs, maxFiles, maxChangedLines) {
        const baseTree = sandbox.baseTreeSha;
        if (snapshotTreeSha === baseTree) {
            return {
                treeSha: snapshotTreeSha,
                filesChanged: 0,
                changedLines: 0,
                touchedPaths: [],
                outOfScopePaths: [],
                newSymlinks: [],
                escapedPaths: [],
                withinCaps: true,
                violationReason: null,
            };
        }
        const { stdout: rawOut } = await runGit(['diff-tree', '-r', '--no-commit-id', '--raw', '-z', baseTree, snapshotTreeSha], sandbox.worktreePath);
        const { stdout: numstatOut } = await runGit(['diff-tree', '-r', '--no-commit-id', '--numstat', '-z', baseTree, snapshotTreeSha], sandbox.worktreePath);
        const newSymlinks = new Set();
        const escapedPaths = new Set();
        const touchedSet = new Set();
        // Parse `--raw -z` records: ":oldMode newMode oldSha newSha status\0path\0" (or two paths for rename/copy)
        const rawTokens = rawOut.split('\0').filter((t) => t.length > 0);
        for (let i = 0; i < rawTokens.length; i++) {
            const meta = rawTokens[i];
            if (!meta.startsWith(':'))
                continue;
            const fields = meta.slice(1).split(' ');
            const newMode = fields[1] ?? '';
            const status = fields[4] ?? '';
            const filePath = rawTokens[i + 1];
            if (!filePath)
                break;
            i += 1;
            if (status.startsWith('R') || status.startsWith('C')) {
                const destPath = rawTokens[i + 1];
                if (destPath) {
                    i += 1;
                    touchedSet.add(destPath);
                    if (newMode === '120000')
                        newSymlinks.add(destPath);
                }
            }
            else {
                touchedSet.add(filePath);
                if (newMode === '120000')
                    newSymlinks.add(filePath);
            }
        }
        // Parse `--numstat -z`: "added\tdeleted\tpath\0"
        let changedLines = 0;
        const numTokens = numstatOut.split('\0').filter((t) => t.length > 0);
        for (let i = 0; i < numTokens.length; i++) {
            const token = numTokens[i];
            const parts = token.split('\t');
            if (parts.length >= 3) {
                const added = parts[0] === '-' ? 0 : Number.parseInt(parts[0], 10) || 0;
                const deleted = parts[1] === '-' ? 0 : Number.parseInt(parts[1], 10) || 0;
                changedLines += added + deleted;
                const p = parts.slice(2).join('\t');
                if (p)
                    touchedSet.add(p);
            }
        }
        const touchedPaths = Array.from(touchedSet).sort();
        const outOfScopePaths = [];
        for (const rel of touchedPaths) {
            const containment = checkRealpathContainment(sandbox.worktreePath, rel);
            if (containment.isSymlink)
                newSymlinks.add(rel);
            if (containment.escaped)
                escapedPaths.add(rel);
            if (!matchesAnyGlob(rel, allowedGlobs)) {
                outOfScopePaths.push(rel);
            }
        }
        const filesChanged = touchedPaths.length;
        const symlinkArr = Array.from(newSymlinks).sort();
        const escapedArr = Array.from(escapedPaths).sort();
        let violationReason = null;
        if (symlinkArr.length > 0) {
            violationReason = `SYMLINK_BLOCKED: Newly introduced symlinks rejected (${symlinkArr.join(', ')})`;
        }
        else if (escapedArr.length > 0) {
            violationReason = `PATH_ESCAPE_BLOCKED: Paths escaped worktree containment (${escapedArr.join(', ')})`;
        }
        else if (outOfScopePaths.length > 0) {
            violationReason = `SCOPE_VIOLATION: Touched paths outside allowedGlobs (${outOfScopePaths.join(', ')})`;
        }
        else if (filesChanged > maxFiles) {
            violationReason = `CHURN_FILES_EXCEEDED: ${filesChanged} files exceeds maxFiles=${maxFiles}`;
        }
        else if (changedLines > maxChangedLines) {
            violationReason = `CHURN_LINES_EXCEEDED: ${changedLines} lines exceeds maxChangedLines=${maxChangedLines}`;
        }
        return {
            treeSha: snapshotTreeSha,
            filesChanged,
            changedLines,
            touchedPaths,
            outOfScopePaths,
            newSymlinks: symlinkArr,
            escapedPaths: escapedArr,
            withinCaps: violationReason === null,
            violationReason,
        };
    }
    static async rollbackToTree(worktreePath, targetTreeSha) {
        await runGit(['read-tree', '--reset', '-u', targetTreeSha], worktreePath);
        await runGit(['clean', '-fd'], worktreePath);
    }
    static async cleanupSandbox(sandbox) {
        if (fs_1.default.existsSync(sandbox.worktreePath)) {
            await worktree_manager_1.WorktreeManager.removeWorktree({
                repoPath: sandbox.repoPath,
                worktreePath: sandbox.worktreePath,
                force: true,
                deleteBranch: true,
            });
        }
        else {
            await worktree_manager_1.WorktreeManager.pruneWorktrees(sandbox.repoPath);
        }
    }
}
exports.WorktreeSandbox = WorktreeSandbox;
