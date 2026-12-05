"use strict";
var __importDefault = (this && this.__importDefault) || function (mod) {
    return (mod && mod.__esModule) ? mod : { "default": mod };
};
Object.defineProperty(exports, "__esModule", { value: true });
exports.computeWorkspaceFingerprint = computeWorkspaceFingerprint;
const child_process_1 = require("child_process");
const fs_1 = __importDefault(require("fs"));
const path_1 = __importDefault(require("path"));
const gravitas_policy_1 = require("./gravitas-policy");
const IGNORED_DIRS = new Set(['.git', 'node_modules', 'dist', '.cache', 'coverage', '.worktrees']);
function collectFilesRecursive(dir, root, out) {
    let entries;
    try {
        entries = fs_1.default.readdirSync(dir, { withFileTypes: true });
    }
    catch {
        return;
    }
    entries.sort((a, b) => a.name.localeCompare(b.name));
    for (const entry of entries) {
        if (IGNORED_DIRS.has(entry.name))
            continue;
        const full = path_1.default.join(dir, entry.name);
        if (entry.isDirectory()) {
            collectFilesRecursive(full, root, out);
        }
        else if (entry.isFile()) {
            const rel = path_1.default.relative(root, full).replace(/\\/g, '/');
            out.push({ rel, sha256: (0, gravitas_policy_1.computeFileSha256)(full) });
        }
    }
}
function collectNonGitScopeSnapshot(repoRoot, scopes) {
    const rootCanonical = (0, gravitas_policy_1.canonicalizePath)('.', repoRoot);
    const files = [];
    const targets = scopes.length > 0 ? scopes : ['.'];
    for (const rawScope of targets) {
        const cleaned = rawScope.replace(/[/\\]\*\*?$/, '');
        const target = (0, gravitas_policy_1.canonicalizePath)(cleaned === '**' || cleaned === '*' ? '.' : cleaned, rootCanonical);
        try {
            const stat = fs_1.default.statSync(target);
            if (stat.isFile()) {
                files.push({
                    rel: path_1.default.relative(rootCanonical, target).replace(/\\/g, '/'),
                    sha256: (0, gravitas_policy_1.computeFileSha256)(target),
                });
            }
            else if (stat.isDirectory()) {
                collectFilesRecursive(target, rootCanonical, files);
            }
        }
        catch {
            // Target does not exist yet
        }
    }
    const deduped = new Map();
    for (const f of files) {
        deduped.set(f.rel, f.sha256);
    }
    return Array.from(deduped.entries())
        .sort((a, b) => a[0].localeCompare(b[0]))
        .map(([rel, sha256]) => ({ rel, sha256 }));
}
function isGitRepo(repoRoot) {
    try {
        const out = (0, child_process_1.execFileSync)('git', ['rev-parse', '--is-inside-work-tree'], {
            cwd: repoRoot,
            encoding: 'utf8',
            stdio: ['ignore', 'pipe', 'ignore'],
            timeout: 3000,
        });
        return out.trim() === 'true';
    }
    catch {
        return false;
    }
}
/**
 * Deterministic workspace fingerprint over tracked git diff + untracked files,
 * falling back to hashing scoped files directly when outside a git repo.
 */
function computeWorkspaceFingerprint(repoRoot, allowedWriteScope = []) {
    if (!fs_1.default.existsSync(repoRoot)) {
        return (0, gravitas_policy_1.sha256Hex)({ missing_root: repoRoot });
    }
    if (isGitRepo(repoRoot)) {
        try {
            const status = (0, child_process_1.execFileSync)('git', ['status', '--porcelain', '-uall'], {
                cwd: repoRoot,
                encoding: 'utf8',
                stdio: ['ignore', 'pipe', 'ignore'],
                timeout: 5000,
                maxBuffer: 4 * 1024 * 1024,
            });
            const diff = (0, child_process_1.execFileSync)('git', ['diff', 'HEAD'], {
                cwd: repoRoot,
                encoding: 'utf8',
                stdio: ['ignore', 'pipe', 'ignore'],
                timeout: 5000,
                maxBuffer: 4 * 1024 * 1024,
            });
            // Hash untracked files reported in porcelain status
            const untrackedHashes = [];
            for (const line of status.split('\n')) {
                if (line.startsWith('?? ')) {
                    const relPath = line.slice(3).trim();
                    const full = path_1.default.join(repoRoot, relPath);
                    untrackedHashes.push({ path: relPath, sha256: (0, gravitas_policy_1.computeFileSha256)(full) });
                }
            }
            const head = (0, child_process_1.execFileSync)('git', ['rev-parse', '--verify', 'HEAD'], {
                cwd: repoRoot,
                encoding: 'utf8',
                stdio: ['ignore', 'pipe', 'ignore'],
                timeout: 3000,
            }).trim();
            return (0, gravitas_policy_1.sha256Hex)({
                mode: 'git',
                head,
                status,
                diff,
                untracked: untrackedHashes,
            });
        }
        catch {
            // Fall back to snapshot if git HEAD does not exist (unborn branch) or fails
        }
    }
    return (0, gravitas_policy_1.sha256Hex)({
        mode: 'fs',
        files: collectNonGitScopeSnapshot(repoRoot, allowedWriteScope),
    });
}
