"use strict";
var __importDefault = (this && this.__importDefault) || function (mod) {
    return (mod && mod.__esModule) ? mod : { "default": mod };
};
Object.defineProperty(exports, "__esModule", { value: true });
exports.canonicalJson = canonicalJson;
exports.sha256Hex = sha256Hex;
exports.computeFileSha256 = computeFileSha256;
exports.actionFingerprint = actionFingerprint;
exports.getGenesisHash = getGenesisHash;
exports.expandTilde = expandTilde;
exports.detectCaseInsensitiveFs = detectCaseInsensitiveFs;
exports.canonicalizePath = canonicalizePath;
exports.pathKey = pathKey;
exports.isPathInScope = isPathInScope;
exports.isBaselineDeniedPath = isBaselineDeniedPath;
exports.isBroadWriteScope = isBroadWriteScope;
exports.classifyShellCommand = classifyShellCommand;
exports.evaluateAction = evaluateAction;
exports.decidePlanningPolicy = decidePlanningPolicy;
const crypto_1 = __importDefault(require("crypto"));
const fs_1 = __importDefault(require("fs"));
const os_1 = __importDefault(require("os"));
const path_1 = __importDefault(require("path"));
const gravitas_types_1 = require("./gravitas-types");
const GENESIS_HASH = '0'.repeat(64);
function canonicalJson(value) {
    if (value === null || typeof value !== 'object') {
        return JSON.stringify(value);
    }
    if (Array.isArray(value)) {
        return '[' + value.map((item) => canonicalJson(item)).join(',') + ']';
    }
    const obj = value;
    const keys = Object.keys(obj).sort();
    return ('{' +
        keys
            .filter((k) => obj[k] !== undefined)
            .map((k) => JSON.stringify(k) + ':' + canonicalJson(obj[k]))
            .join(',') +
        '}');
}
function sha256Hex(value) {
    const payload = typeof value === 'string' ? value : canonicalJson(value);
    return crypto_1.default.createHash('sha256').update(payload, 'utf8').digest('hex');
}
function computeFileSha256(filePath) {
    try {
        const stat = fs_1.default.statSync(filePath);
        if (!stat.isFile())
            return null;
        const hash = crypto_1.default.createHash('sha256');
        const data = fs_1.default.readFileSync(filePath);
        hash.update(data);
        return hash.digest('hex');
    }
    catch {
        return null;
    }
}
function actionFingerprint(tool, args = {}) {
    return sha256Hex({ tool, input: args }).slice(0, 16);
}
function getGenesisHash() {
    return GENESIS_HASH;
}
function expandTilde(target) {
    if (target === '~') {
        return os_1.default.homedir();
    }
    if (target.startsWith('~/') || target.startsWith('~\\')) {
        return path_1.default.join(os_1.default.homedir(), target.slice(2));
    }
    return target;
}
function detectCaseInsensitiveFs(dirPath) {
    if (process.platform === 'win32' || process.platform === 'darwin') {
        // Probe actual filesystem if dir exists; default true on Windows, probe on macOS/Linux
        try {
            const upper = dirPath.toUpperCase();
            const lower = dirPath.toLowerCase();
            if (upper !== lower && fs_1.default.existsSync(upper) && fs_1.default.existsSync(lower)) {
                const s1 = fs_1.default.statSync(upper);
                const s2 = fs_1.default.statSync(lower);
                return s1.ino === s2.ino && s1.dev === s2.dev;
            }
        }
        catch {
            // fall through
        }
        return process.platform === 'win32';
    }
    return false;
}
/**
 * Resolve symlinks on the deepest existing ancestor so non-existent child paths
 * inside a symlinked directory still resolve to their true physical destination.
 */
function canonicalizePath(target, repoRoot) {
    const expanded = expandTilde(target);
    const resolvedRoot = canonicalizeExistingRoot(repoRoot);
    const resolved = path_1.default.isAbsolute(expanded)
        ? path_1.default.resolve(expanded)
        : path_1.default.resolve(resolvedRoot, expanded);
    const missingParts = [];
    let cursor = resolved;
    while (true) {
        try {
            const realAncestor = fs_1.default.realpathSync.native(cursor);
            return missingParts.length > 0
                ? path_1.default.join(realAncestor, ...missingParts.reverse())
                : realAncestor;
        }
        catch {
            const parent = path_1.default.dirname(cursor);
            if (parent === cursor) {
                return resolved;
            }
            missingParts.push(path_1.default.basename(cursor));
            cursor = parent;
        }
    }
}
function canonicalizeExistingRoot(repoRoot) {
    const expanded = path_1.default.resolve(expandTilde(repoRoot));
    try {
        return fs_1.default.realpathSync.native(expanded);
    }
    catch {
        return expanded;
    }
}
function pathKey(resolvedPath, caseInsensitive = false) {
    return caseInsensitive ? resolvedPath.toLowerCase() : resolvedPath;
}
function isPathInScope(target, scopes, repoRoot, caseInsensitive) {
    if (!target || scopes.length === 0) {
        return false;
    }
    const fold = caseInsensitive ?? detectCaseInsensitiveFs(repoRoot);
    const resolvedTarget = pathKey(canonicalizePath(target, repoRoot), fold);
    for (const scope of scopes) {
        if (!scope || typeof scope !== 'string')
            continue;
        const cleanedScope = scope.replace(/[/\\]\*\*?$/, '');
        const scopeTarget = cleanedScope === '**' || cleanedScope === '*' ? '.' : cleanedScope;
        const resolvedScope = pathKey(canonicalizePath(scopeTarget, repoRoot), fold);
        const rel = path_1.default.relative(resolvedScope, resolvedTarget);
        if (rel === '' || (!rel.startsWith('..') && !path_1.default.isAbsolute(rel))) {
            return true;
        }
    }
    return false;
}
/**
 * Non-overridable baseline deny list protecting VCS metadata, secrets, DBs,
 * and Gravitas control-plane files from accidental agent edits.
 */
function isBaselineDeniedPath(target, repoRoot) {
    const resolved = canonicalizePath(target, repoRoot);
    const rootCanonical = canonicalizePath('.', repoRoot);
    const rel = path_1.default.relative(rootCanonical, resolved).replace(/\\/g, '/');
    const segments = rel.split('/').filter(Boolean);
    const base = path_1.default.basename(resolved).toLowerCase();
    if (segments.includes('.git')) {
        return 'VCS metadata (.git) is protected by baseline deny policy';
    }
    if (/^\.env(\..+)?$/i.test(base)) {
        return `Environment secret file (${base}) is protected by baseline deny policy`;
    }
    if (/\.(db|db-wal|db-shm|sqlite|sqlite3)$/i.test(base)) {
        return `Database file (${base}) is protected by baseline deny policy`;
    }
    if (base === '.gravitas.json' ||
        segments.includes('.gravitas') ||
        base.startsWith('gravitas-anchors') ||
        /^gravitas-(policy|store|types)\.(ts|js)$/.test(base)) {
        return `Gravitas control-plane file (${base}) is protected by baseline deny policy`;
    }
    return null;
}
function isBroadWriteScope(scopes, repoRoot) {
    if (scopes.length === 0)
        return false;
    const rootCanonical = canonicalizePath('.', repoRoot);
    for (const scope of scopes) {
        if (!scope || typeof scope !== 'string')
            continue;
        const trimmed = scope.trim();
        if (trimmed === '.' || trimmed === './' || trimmed === '**' || trimmed === '*') {
            return true;
        }
        const cleaned = trimmed.replace(/[/\\]\*\*?$/, '');
        const resolvedScope = canonicalizePath(cleaned, repoRoot);
        const rel = path_1.default.relative(resolvedScope, rootCanonical);
        // If resolvedScope equals repoRoot or is a parent directory of repoRoot
        if (rel === '' || (!rel.startsWith('..') && !path_1.default.isAbsolute(rel))) {
            return true;
        }
    }
    return false;
}
// ─── Fail-Closed Shell Classifier ────────────────────────────────────────────
const READ_ONLY_SIMPLE_BINARIES = new Set([
    'ls',
    'cat',
    'head',
    'tail',
    'wc',
    'pwd',
    'echo',
    'printf',
    'which',
    'stat',
    'file',
    'grep',
    'rg',
    'basename',
    'dirname',
]);
const READ_ONLY_GIT_SUBCOMMANDS = new Set([
    'status',
    'diff',
    'log',
    'show',
    'rev-parse',
    'ls-files',
]);
const DESTRUCTIVE_PATTERNS = [
    /\brm\s+(-[a-zA-Z]*[rf][a-zA-Z]*\b|--recursive\b|--force\b)/,
    /\bxargs\b[^|;&]*\brm\b/,
    /\bfind\b[^|;&]*\s-delete\b/,
    /\bgit\s+reset\s+--hard\b/,
    /\bgit\s+clean\s+-[a-zA-Z]*f/,
    /\bgit\s+push\s+.*(--force|-f)\b/,
    /\bmkfs(\.[a-z0-9]+)?\b/,
    /\bdd\s+/,
    /\bDROP\s+(TABLE|DATABASE|SCHEMA)\b/i,
    /\bTRUNCATE\s+TABLE\b/i,
    /\b(curl|wget)\b[^|;&]*\|\s*(sh|bash|zsh|dash)\b/,
    />\s*\/dev\/sd[a-z]/,
];
function maxMutation(a, b) {
    const rank = { none: 0, scoped: 1, destructive: 2 };
    return rank[a] >= rank[b] ? a : b;
}
function hasSubshellOrExpansion(command) {
    let inSingle = false;
    for (let i = 0; i < command.length; i++) {
        const ch = command[i];
        if (ch === '\\' && !inSingle) {
            i++;
            continue;
        }
        if (ch === "'") {
            inSingle = !inSingle;
            continue;
        }
        if (!inSingle) {
            if (ch === '`')
                return true;
            if ((ch === '$' || ch === '<' || ch === '>') && command[i + 1] === '(') {
                return true;
            }
        }
    }
    return false;
}
function splitShellSegments(command) {
    const segments = [];
    let current = '';
    let inSingle = false;
    let inDouble = false;
    for (let i = 0; i < command.length; i++) {
        const ch = command[i];
        if (ch === '\\' && !inSingle && i + 1 < command.length) {
            current += ch + command[i + 1];
            i++;
            continue;
        }
        if (ch === "'" && !inDouble) {
            inSingle = !inSingle;
            current += ch;
            continue;
        }
        if (ch === '"' && !inSingle) {
            inDouble = !inDouble;
            current += ch;
            continue;
        }
        if (!inSingle && !inDouble) {
            const two = command.slice(i, i + 2);
            if (two === '&&' || two === '||') {
                if (current.trim())
                    segments.push(current.trim());
                current = '';
                i++;
                continue;
            }
            if (ch === ';' || ch === '|' || ch === '\n') {
                if (current.trim())
                    segments.push(current.trim());
                current = '';
                continue;
            }
        }
        current += ch;
    }
    if (current.trim()) {
        segments.push(current.trim());
    }
    return segments;
}
function tokenizeSegment(segment) {
    const tokens = [];
    let current = '';
    let inSingle = false;
    let inDouble = false;
    for (let i = 0; i < segment.length; i++) {
        const ch = segment[i];
        if (ch === '\\' && !inSingle && i + 1 < segment.length) {
            current += segment[i + 1];
            i++;
            continue;
        }
        if (ch === "'" && !inDouble) {
            inSingle = !inSingle;
            continue;
        }
        if (ch === '"' && !inSingle) {
            inDouble = !inDouble;
            continue;
        }
        if (!inSingle && !inDouble && /\s/.test(ch)) {
            if (current) {
                tokens.push(current);
                current = '';
            }
            continue;
        }
        current += ch;
    }
    if (current)
        tokens.push(current);
    return tokens;
}
function extractRedirects(segment) {
    const targets = [];
    let inSingle = false;
    let inDouble = false;
    for (let i = 0; i < segment.length; i++) {
        const ch = segment[i];
        if (ch === '\\' && !inSingle) {
            i++;
            continue;
        }
        if (ch === "'" && !inDouble) {
            inSingle = !inSingle;
            continue;
        }
        if (ch === '"' && !inSingle) {
            inDouble = !inDouble;
            continue;
        }
        if (!inSingle && !inDouble && ch === '>') {
            if (segment[i + 1] === '>')
                i++;
            // Skip whitespace after > or >>
            let j = i + 1;
            while (j < segment.length && /\s/.test(segment[j]))
                j++;
            if (segment[j] === '&') {
                i = j;
                continue;
            }
            let target = '';
            let qSingle = false;
            let qDouble = false;
            while (j < segment.length) {
                const c = segment[j];
                if (c === "'" && !qDouble) {
                    qSingle = !qSingle;
                    j++;
                    continue;
                }
                if (c === '"' && !qSingle) {
                    qDouble = !qDouble;
                    j++;
                    continue;
                }
                if (!qSingle && !qDouble && (/\s/.test(c) || c === ';'))
                    break;
                target += c;
                j++;
            }
            if (target && !target.startsWith('/dev/null')) {
                targets.push(target);
            }
            i = j - 1;
        }
    }
    return targets;
}
function classifySingleSegment(segment) {
    const redirects = extractRedirects(segment);
    const tokens = tokenizeSegment(segment);
    if (tokens.length === 0) {
        return {
            mutation: redirects.length > 0 ? 'scoped' : 'none',
            targetPaths: redirects,
            reason: redirects.length > 0 ? 'shell-redirection' : 'empty-segment',
        };
    }
    // Strip leading ENV=val assignments
    let idx = 0;
    while (idx < tokens.length && /^[A-Za-z_][A-Za-z0-9_]*=/.test(tokens[idx])) {
        idx++;
    }
    if (idx >= tokens.length) {
        return {
            mutation: redirects.length > 0 ? 'scoped' : 'none',
            targetPaths: redirects,
            reason: redirects.length > 0 ? 'shell-redirection' : 'env-assignment-only',
        };
    }
    const bin = path_1.default.basename(tokens[idx]);
    const args = tokens.slice(idx + 1);
    const targetPaths = [...redirects];
    if (bin === 'tee') {
        const teeTargets = args.filter((a) => !a.startsWith('-') && !a.startsWith('/dev/null'));
        targetPaths.push(...teeTargets);
        return { mutation: 'scoped', targetPaths, reason: 'tee-write' };
    }
    if (redirects.length > 0) {
        return { mutation: 'scoped', targetPaths, reason: 'shell-redirection' };
    }
    if (bin === 'git') {
        // Skip global options like -C <dir>, --no-pager, --git-dir=...
        let subIdx = 0;
        while (subIdx < args.length && args[subIdx].startsWith('-')) {
            const flag = args[subIdx];
            if ((flag === '-C' || flag === '--git-dir' || flag === '--work-tree') && subIdx + 1 < args.length) {
                subIdx += 2;
            }
            else {
                subIdx += 1;
            }
        }
        const sub = args[subIdx] || '';
        if (READ_ONLY_GIT_SUBCOMMANDS.has(sub)) {
            return { mutation: 'none', targetPaths, reason: `git-read-only:${sub}` };
        }
        if (sub === 'branch') {
            const branchArgs = args.slice(subIdx + 1);
            const mutatingFlag = branchArgs.some((a) => /^(-[dDmMcCf]|--delete|--move|--copy|--force|--set-upstream-to|--unset-upstream)/.test(a));
            const positional = branchArgs.filter((a) => !a.startsWith('-'));
            if (!mutatingFlag && positional.length === 0) {
                return { mutation: 'none', targetPaths, reason: 'git-read-only:branch' };
            }
        }
        return { mutation: 'scoped', targetPaths, reason: `git-mutating:${sub || 'unknown'}` };
    }
    if (bin === 'find') {
        if (args.includes('-delete')) {
            return { mutation: 'destructive', targetPaths, reason: 'find-delete' };
        }
        const mutatingFlags = new Set(['-exec', '-execdir', '-ok', '-okdir', '-fprint', '-fprint0', '-fprintf', '-fls']);
        if (args.some((a) => mutatingFlags.has(a))) {
            return { mutation: 'scoped', targetPaths, reason: 'find-exec-or-write' };
        }
        return { mutation: 'none', targetPaths, reason: 'find-read-only' };
    }
    if (bin === 'sed') {
        const inPlace = args.some((a) => a === '--in-place' || a.startsWith('--in-place=') || /^-[^-]*i/.test(a));
        if (inPlace) {
            return { mutation: 'scoped', targetPaths, reason: 'sed-in-place' };
        }
        return { mutation: 'none', targetPaths, reason: 'sed-stream-only' };
    }
    if (bin === 'rg') {
        if (args.some((a) => a === '--pre' || a.startsWith('--pre='))) {
            return { mutation: 'scoped', targetPaths, reason: 'rg-preprocessor' };
        }
        return { mutation: 'none', targetPaths, reason: 'rg-read-only' };
    }
    if (READ_ONLY_SIMPLE_BINARIES.has(bin)) {
        return { mutation: 'none', targetPaths, reason: `allowlisted:${bin}` };
    }
    // Fail closed: anything not on the read-only allowlist is NOT read-only.
    return { mutation: 'scoped', targetPaths, reason: `non-allowlisted:${bin}` };
}
function classifyShellCommand(command) {
    const trimmed = command.trim();
    if (!trimmed) {
        return { mutation: 'none', targetPaths: [], reason: 'empty-command' };
    }
    let worst = 'none';
    const allTargets = new Set();
    const reasons = [];
    for (const pattern of DESTRUCTIVE_PATTERNS) {
        if (pattern.test(trimmed)) {
            worst = 'destructive';
            reasons.push(`destructive:${pattern.source}`);
        }
    }
    if (hasSubshellOrExpansion(trimmed)) {
        worst = maxMutation(worst, 'scoped');
        reasons.push('subshell-or-expansion');
    }
    const segments = splitShellSegments(trimmed);
    for (const seg of segments) {
        const segRes = classifySingleSegment(seg);
        worst = maxMutation(worst, segRes.mutation);
        for (const p of segRes.targetPaths) {
            allTargets.add(p);
        }
        if (segRes.mutation !== 'none') {
            reasons.push(segRes.reason);
        }
    }
    return {
        mutation: worst,
        targetPaths: Array.from(allTargets),
        reason: reasons.length > 0 ? reasons.join(',') : 'allowlisted-read-only',
    };
}
function evaluateAction(input) {
    const mode = (0, gravitas_types_1.normalizeMode)(input.mode);
    const { action, allowedWriteScope, forbiddenScope, readFileHashes, failedFingerprints, repoRoot } = input;
    const fingerprint = actionFingerprint(action.tool, {
        kind: action.kind,
        paths: action.paths,
        command: action.command,
        ...(action.args || {}),
    });
    let effectiveMutation = action.mutation;
    let effectivePaths = action.paths;
    if (action.kind === 'execute' && action.command) {
        const classified = classifyShellCommand(action.command);
        effectiveMutation = maxMutation(effectiveMutation, classified.mutation);
        if (classified.targetPaths.length > 0) {
            effectivePaths = Array.from(new Set([...effectivePaths, ...classified.targetPaths]));
        }
    }
    // 1. Read-only mode lock
    if ((action.kind === 'write' || effectiveMutation !== 'none') && gravitas_types_1.READ_ONLY_MODES.has(mode)) {
        return {
            decision: 'deny',
            reason: `Action lock: mode=${mode} is read-only and does not permit ${action.tool}. Switch contract mode to 'implement' or 'debug' to mutate.`,
            reason_code: 'READ_ONLY_MODE_LOCK',
            fingerprint,
            mutation_level: effectiveMutation,
        };
    }
    // 2. Non-overridable baseline deny list (.git, .env*, DBs, Gravitas files)
    if (action.kind === 'write' || effectiveMutation !== 'none') {
        for (const p of effectivePaths) {
            const deniedReason = isBaselineDeniedPath(p, repoRoot);
            if (deniedReason) {
                return {
                    decision: 'deny',
                    reason: `Baseline deny: ${p} (${deniedReason}).`,
                    reason_code: 'BASELINE_DENY',
                    fingerprint,
                    mutation_level: effectiveMutation,
                };
            }
        }
    }
    // 3. Forbidden scope (explicit deny wins over allowedWriteScope)
    if (forbiddenScope.length > 0 &&
        (action.kind === 'write' || action.kind === 'execute' || action.kind === 'network')) {
        const blocked = effectivePaths.filter((p) => isPathInScope(p, forbiddenScope, repoRoot));
        if (blocked.length > 0) {
            return {
                decision: 'deny',
                reason: `Forbidden scope: [${blocked.join(', ')}] is inside forbidden_scope.`,
                reason_code: 'FORBIDDEN_SCOPE',
                fingerprint,
                mutation_level: effectiveMutation,
            };
        }
    }
    // 4. Allowed write scope guard
    if (allowedWriteScope.length > 0 && action.kind === 'write') {
        const stray = effectivePaths.filter((p) => !isPathInScope(p, allowedWriteScope, repoRoot));
        if (stray.length > 0) {
            return {
                decision: 'deny',
                reason: `Scope violation: [${stray.join(', ')}] is outside allowed_write_scope [${allowedWriteScope.join(', ')}].`,
                reason_code: 'OUTSIDE_WRITE_SCOPE',
                fingerprint,
                mutation_level: effectiveMutation,
            };
        }
    }
    if (allowedWriteScope.length > 0 &&
        (action.kind === 'execute' || action.kind === 'network') &&
        effectivePaths.length > 0 &&
        effectiveMutation !== 'none') {
        const stray = effectivePaths.filter((p) => !isPathInScope(p, allowedWriteScope, repoRoot));
        if (stray.length > 0) {
            return {
                decision: 'deny',
                reason: `Scope violation: shell writes to [${stray.join(', ')}] outside allowed_write_scope.`,
                reason_code: 'SHELL_OUTSIDE_WRITE_SCOPE',
                fingerprint,
                mutation_level: effectiveMutation,
            };
        }
    }
    // 5. Destructive operations require explicit confirmation
    if (effectiveMutation === 'destructive') {
        return {
            decision: 'force_ask',
            reason: 'Destructive operation requires explicit user confirmation.',
            reason_code: 'DESTRUCTIVE_CONFIRMATION_REQUIRED',
            fingerprint,
            mutation_level: effectiveMutation,
        };
    }
    // 6. Ground before mutating + hash freshness check (Invariant 1)
    if (action.kind === 'write' && effectivePaths.length > 0) {
        const fold = detectCaseInsensitiveFs(repoRoot);
        const canonicalReadMap = new Map();
        for (const [rawPath, hash] of readFileHashes.entries()) {
            canonicalReadMap.set(pathKey(canonicalizePath(rawPath, repoRoot), fold), hash);
        }
        for (const p of effectivePaths) {
            const resolved = canonicalizePath(p, repoRoot);
            if (fs_1.default.existsSync(resolved)) {
                const key = pathKey(resolved, fold);
                if (!canonicalReadMap.has(key)) {
                    return {
                        decision: 'deny',
                        reason: `Read-before-write violation: ${p} exists on disk and has not been read in this contract session (Invariant 1).`,
                        reason_code: 'UNGROUNDED_MUTATION',
                        fingerprint,
                        mutation_level: effectiveMutation,
                    };
                }
                const recordedHash = canonicalReadMap.get(key);
                const currentHash = computeFileSha256(resolved);
                if (recordedHash !== null && currentHash !== null && recordedHash !== currentHash) {
                    return {
                        decision: 'deny',
                        reason: `Stale read: ${p} changed on disk since last recorded read. Re-read before editing (Invariant 1).`,
                        reason_code: 'STALE_READ',
                        fingerprint,
                        mutation_level: effectiveMutation,
                    };
                }
            }
        }
    }
    // 7. Never exact-retry a failure
    if (failedFingerprints.has(fingerprint)) {
        return {
            decision: 'deny',
            reason: `Duplicate failed action (${fingerprint}): this exact operation failed previously. Record a failure_resolution with a changed diagnosis/strategy or try a different approach (Invariant 4).`,
            reason_code: 'DUPLICATE_FAILED_ACTION',
            fingerprint,
            mutation_level: effectiveMutation,
        };
    }
    // 8. Broad write scope confirmation (e.g. allowed_write_scope: ['.'])
    if ((action.kind === 'write' || effectiveMutation !== 'none') &&
        isBroadWriteScope(allowedWriteScope, repoRoot)) {
        return {
            decision: 'force_ask',
            reason: `Broad write scope [${allowedWriteScope.join(', ')}] grants repo-wide access; explicit user confirmation required.`,
            reason_code: 'BROAD_WRITE_SCOPE_CONFIRMATION',
            fingerprint,
            mutation_level: effectiveMutation,
        };
    }
    return {
        decision: 'allow',
        reason: '',
        reason_code: 'ALLOWED',
        fingerprint,
        mutation_level: effectiveMutation,
    };
}
// ─── Planning Policy ─────────────────────────────────────────────────────────
function selectDelegation(signals, highStakes, files) {
    if (signals.localization_uncertain) {
        return { delegation: 'investigator', reasonCodes: ['localization-uncertain'] };
    }
    if (signals.strict && signals.security) {
        return { delegation: 'test-adversary', reasonCodes: ['strict-security'] };
    }
    if (highStakes && (signals.broad_fanout || files > 3)) {
        return { delegation: 'impact-auditor', reasonCodes: ['blast-radius-uncertain'] };
    }
    if (highStakes) {
        return { delegation: 'reviewer', reasonCodes: ['risky-implementation'] };
    }
    if ((signals.independent_workstreams ?? 1) > 1) {
        return { delegation: 'none', reasonCodes: ['parallel-workstreams-require-explicit-split'] };
    }
    return { delegation: 'none', reasonCodes: [] };
}
function decidePlanningPolicy(signals = {}, mode) {
    const uncertainty = signals.uncertainty ?? 'low';
    const repeated = Math.max(0, Math.floor(signals.repeated_failures ?? 0));
    const files = Math.max(1, Math.floor(signals.files ?? 1));
    const highStakes = Boolean(signals.destructive ||
        signals.security ||
        signals.auth ||
        signals.migration ||
        signals.broad_fanout);
    const reasonCodes = [];
    let planning = 'direct';
    let contextDepth = 'target';
    let verificationDepth = 'targeted';
    if ((signals.read_only || signals.trivial) && !highStakes) {
        reasonCodes.push(signals.read_only ? 'read-only-or-trivial' : 'trivial-localized');
    }
    else if (signals.assumptions_invalidated ||
        signals.scope_expanded ||
        repeated >= 2 ||
        signals.validator_failure === 'diagnosis-changed') {
        if (signals.assumptions_invalidated)
            reasonCodes.push('assumptions-invalidated');
        if (signals.scope_expanded)
            reasonCodes.push('scope-expanded');
        if (repeated >= 2)
            reasonCodes.push('repeated-failure');
        if (signals.validator_failure === 'diagnosis-changed') {
            reasonCodes.push('validator-changed-diagnosis');
        }
        planning = 'replan';
        contextDepth = 'dependency';
        verificationDepth = 'impact';
    }
    else if (highStakes || uncertainty === 'high') {
        for (const key of ['destructive', 'security', 'auth', 'migration', 'broad_fanout']) {
            if (signals[key])
                reasonCodes.push(key.replace(/_/g, '-'));
        }
        if (uncertainty === 'high')
            reasonCodes.push('high-uncertainty');
        planning = 'deep';
        contextDepth = 'subsystem';
        verificationDepth = highStakes ? 'full' : 'impact';
    }
    else if (signals.dependent_files ||
        signals.shared_module ||
        files > 1 ||
        uncertainty === 'medium') {
        if (signals.dependent_files)
            reasonCodes.push('dependent-files');
        if (signals.shared_module)
            reasonCodes.push('shared-module');
        if (files > 1)
            reasonCodes.push('multiple-files');
        if (uncertainty === 'medium')
            reasonCodes.push('medium-uncertainty');
        planning = 'compact';
        contextDepth = 'dependency';
        verificationDepth = 'impact';
    }
    else {
        reasonCodes.push('single-file-low-uncertainty');
    }
    const del = selectDelegation(signals, highStakes, files);
    const mergedCodes = Array.from(new Set([...reasonCodes, ...del.reasonCodes])).sort();
    return {
        planning,
        context_depth: contextDepth,
        verification_depth: verificationDepth,
        delegation: del.delegation,
        reason_codes: mergedCodes,
        ...(mode !== undefined ? { mode: (0, gravitas_types_1.normalizeMode)(mode) } : {}),
    };
}
