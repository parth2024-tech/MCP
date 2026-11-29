"use strict";
var __importDefault = (this && this.__importDefault) || function (mod) {
    return (mod && mod.__esModule) ? mod : { "default": mod };
};
Object.defineProperty(exports, "__esModule", { value: true });
exports.DEFAULT_STAGE_TIMEOUT_MS = exports.DEFAULT_MAX_OUTPUT_BYTES = void 0;
exports.touchesRagSurface = touchesRagSurface;
exports.touchesRoutingSurface = touchesRoutingSurface;
exports.parseSafeCommand = parseSafeCommand;
exports.buildWorktreeExecEnv = buildWorktreeExecEnv;
exports.resolveWorktreeBinary = resolveWorktreeBinary;
exports.runWorktreeCommand = runWorktreeCommand;
exports.parseTscErrorCount = parseTscErrorCount;
exports.parseFailedTestCount = parseFailedTestCount;
exports.parseSgViolationCount = parseSgViolationCount;
exports.parseTargetEvalScore = parseTargetEvalScore;
exports.runLayerAVerification = runLayerAVerification;
const child_process_1 = require("child_process");
const fs_1 = __importDefault(require("fs"));
const path_1 = __importDefault(require("path"));
exports.DEFAULT_MAX_OUTPUT_BYTES = 512 * 1024;
exports.DEFAULT_STAGE_TIMEOUT_MS = 120_000;
const SHELL_OPERATOR_RE = /(?:&&|\|\||[;|`<>]|\$\(|[\r\n])/;
const RAG_TOUCH_RE = /^(?:src\/services\/rag\/|src\/tools\/rag_query\.ts|evals\/rag\/|src\/config\/rag-config\.ts)/;
const ROUTING_TOUCH_RE = /^(?:skills\/|config\/active-skills\.txt|evals\/routing\/|src\/services\/embedding-service\.js)/;
function touchesRagSurface(touchedPaths) {
    return touchedPaths.some((p) => RAG_TOUCH_RE.test(p.replace(/\\/g, '/').replace(/^\.\//, '')));
}
function touchesRoutingSurface(touchedPaths) {
    return touchedPaths.some((p) => ROUTING_TOUCH_RE.test(p.replace(/\\/g, '/').replace(/^\.\//, '')));
}
/**
 * Splits a deterministic command string into [bin, ...args] with ZERO shell invocation.
 * Rejects shell chaining/redirection metacharacters fail-closed.
 */
function parseSafeCommand(commandStr) {
    const trimmed = commandStr.trim();
    if (!trimmed) {
        throw new Error('Command string cannot be empty');
    }
    if (SHELL_OPERATOR_RE.test(trimmed)) {
        throw new Error(`Unsafe shell operator rejected under shell:false policy: "${trimmed}"`);
    }
    const tokens = [];
    let cur = '';
    let quote = null;
    let escaping = false;
    for (let i = 0; i < trimmed.length; i++) {
        const ch = trimmed[i];
        if (escaping) {
            cur += ch;
            escaping = false;
            continue;
        }
        if (ch === '\\' && quote !== "'") {
            escaping = true;
            continue;
        }
        if ((ch === '"' || ch === "'") && (!quote || quote === ch)) {
            quote = quote === ch ? null : ch;
            continue;
        }
        if (!quote && /\s/.test(ch)) {
            if (cur.length > 0) {
                tokens.push(cur);
                cur = '';
            }
            continue;
        }
        cur += ch;
    }
    if (quote !== null) {
        throw new Error(`Unclosed quote in command: "${trimmed}"`);
    }
    if (cur.length > 0) {
        tokens.push(cur);
    }
    if (tokens.length === 0) {
        throw new Error(`Parsed empty command tokens from "${trimmed}"`);
    }
    let [bin, ...args] = tokens;
    // Normalize `npx <pkg-bin> ...` to direct local `.bin/<pkg-bin>` resolution without npm network fallback
    if (bin === 'npx' && args.length > 0) {
        bin = args[0];
        args = args.slice(1);
    }
    return { bin, args };
}
function getAsePackageRoot() {
    // Works both from src/services/loop and dist/src/services/loop
    const candFromSrc = path_1.default.resolve(__dirname, '..', '..', '..');
    if (fs_1.default.existsSync(path_1.default.join(candFromSrc, 'package.json'))) {
        return candFromSrc;
    }
    const candFromDist = path_1.default.resolve(__dirname, '..', '..', '..', '..');
    if (fs_1.default.existsSync(path_1.default.join(candFromDist, 'package.json'))) {
        return candFromDist;
    }
    return candFromSrc;
}
function buildWorktreeExecEnv(worktreePath, repoRoot, aseRoot) {
    const binDirs = Array.from(new Set([
        path_1.default.join(worktreePath, 'node_modules', '.bin'),
        path_1.default.join(repoRoot, 'node_modules', '.bin'),
        path_1.default.join(aseRoot, 'node_modules', '.bin'),
    ])).filter((d) => fs_1.default.existsSync(d));
    const nodeModuleDirs = Array.from(new Set([
        path_1.default.join(worktreePath, 'node_modules'),
        path_1.default.join(repoRoot, 'node_modules'),
        path_1.default.join(aseRoot, 'node_modules'),
    ])).filter((d) => fs_1.default.existsSync(d));
    const existingPath = process.env.PATH ?? '';
    const combinedPath = [...binDirs, existingPath].filter(Boolean).join(path_1.default.delimiter);
    const existingNodePath = process.env.NODE_PATH ?? '';
    const combinedNodePath = [...nodeModuleDirs, existingNodePath].filter(Boolean).join(path_1.default.delimiter);
    return {
        ...process.env,
        PATH: combinedPath,
        NODE_PATH: combinedNodePath,
        LC_ALL: 'C',
        FORCE_COLOR: '0',
        NO_COLOR: '1',
        CI: process.env.CI ?? 'true',
    };
}
function resolveWorktreeBinary(binName, worktreePath, repoRoot, aseRoot) {
    if (path_1.default.isAbsolute(binName))
        return binName;
    const searchBins = [
        path_1.default.join(worktreePath, 'node_modules', '.bin', binName),
        path_1.default.join(repoRoot, 'node_modules', '.bin', binName),
        path_1.default.join(aseRoot, 'node_modules', '.bin', binName),
    ];
    for (const cand of searchBins) {
        if (fs_1.default.existsSync(cand))
            return cand;
    }
    return binName;
}
/**
 * Executes a single command inside `worktreePath` with `shell: false`, clean node_modules
 * resolution, remaining-deadline `AbortSignal` enforcement, process-group kill on abort,
 * and capped stdout/stderr buffers.
 */
function runWorktreeCommand(params) {
    const realWorktree = fs_1.default.realpathSync(params.worktreePath);
    const realRepoRoot = fs_1.default.existsSync(params.repoRoot)
        ? fs_1.default.realpathSync(params.repoRoot)
        : realWorktree;
    const aseRoot = getAsePackageRoot();
    const env = buildWorktreeExecEnv(realWorktree, realRepoRoot, aseRoot);
    const resolvedBin = resolveWorktreeBinary(params.bin, realWorktree, realRepoRoot, aseRoot);
    const maxBytes = Math.max(4096, params.maxOutputBytes ?? exports.DEFAULT_MAX_OUTPUT_BYTES);
    const cmdLabel = `${params.bin} ${params.args.join(' ')}`.trim();
    if (params.signal?.aborted) {
        return Promise.resolve({
            command: cmdLabel,
            args: params.args,
            resolvedBin,
            cwd: realWorktree,
            exitCode: 124,
            timedOut: true,
            aborted: true,
            stdout: '',
            stderr: 'Command skipped: AbortSignal already aborted before spawn',
            durationMs: 0,
            truncated: false,
        });
    }
    return new Promise((resolve) => {
        const startedAt = performance.now();
        const useProcessGroup = process.platform !== 'win32';
        const child = (0, child_process_1.spawn)(resolvedBin, [...params.args], {
            cwd: realWorktree,
            shell: false,
            env,
            detached: useProcessGroup,
            stdio: ['ignore', 'pipe', 'pipe'],
        });
        const outChunks = [];
        const errChunks = [];
        let outBytes = 0;
        let errBytes = 0;
        let truncated = false;
        let settled = false;
        let timedOut = false;
        let aborted = false;
        let forceKillTimer;
        let localTimeoutTimer;
        const killChildGroup = () => {
            if (child.killed || child.pid === undefined)
                return;
            try {
                if (useProcessGroup) {
                    process.kill(-child.pid, 'SIGTERM');
                }
                else {
                    child.kill('SIGTERM');
                }
            }
            catch {
                // Ignore already-exited race
            }
            forceKillTimer = setTimeout(() => {
                try {
                    if (child.pid !== undefined) {
                        if (useProcessGroup) {
                            process.kill(-child.pid, 'SIGKILL');
                        }
                        else {
                            child.kill('SIGKILL');
                        }
                    }
                }
                catch {
                    // Ignore
                }
            }, 250);
            forceKillTimer.unref?.();
        };
        const onAbort = () => {
            aborted = true;
            timedOut = true;
            killChildGroup();
        };
        if (params.signal) {
            params.signal.addEventListener('abort', onAbort, { once: true });
        }
        const timeoutMs = params.timeoutMs ?? exports.DEFAULT_STAGE_TIMEOUT_MS;
        if (timeoutMs > 0 && Number.isFinite(timeoutMs)) {
            localTimeoutTimer = setTimeout(() => {
                timedOut = true;
                killChildGroup();
            }, Math.max(1, Math.min(timeoutMs, 0x7fffffff)));
            localTimeoutTimer.unref?.();
        }
        const appendBounded = (chunks, curBytes, chunk) => {
            if (curBytes >= maxBytes) {
                truncated = true;
                return curBytes;
            }
            const allow = Math.min(chunk.length, maxBytes - curBytes);
            if (allow < chunk.length)
                truncated = true;
            chunks.push(allow === chunk.length ? chunk : chunk.subarray(0, allow));
            return curBytes + allow;
        };
        child.stdout?.on('data', (d) => {
            outBytes = appendBounded(outChunks, outBytes, Buffer.isBuffer(d) ? d : Buffer.from(d));
        });
        child.stderr?.on('data', (d) => {
            errBytes = appendBounded(errChunks, errBytes, Buffer.isBuffer(d) ? d : Buffer.from(d));
        });
        const finalize = (code) => {
            if (settled)
                return;
            settled = true;
            if (localTimeoutTimer)
                clearTimeout(localTimeoutTimer);
            if (forceKillTimer)
                clearTimeout(forceKillTimer);
            if (params.signal)
                params.signal.removeEventListener('abort', onAbort);
            resolve({
                command: cmdLabel,
                args: params.args,
                resolvedBin,
                cwd: realWorktree,
                exitCode: code,
                timedOut,
                aborted,
                stdout: Buffer.concat(outChunks).toString('utf8'),
                stderr: Buffer.concat(errChunks).toString('utf8'),
                durationMs: Number((performance.now() - startedAt).toFixed(2)),
                truncated,
            });
        };
        child.on('error', (err) => {
            const msg = Buffer.from(`\nSpawn error (${resolvedBin}): ${err.message}`);
            errBytes = appendBounded(errChunks, errBytes, msg);
            finalize(127);
        });
        child.on('close', (code) => {
            finalize(code ?? (timedOut ? 124 : 1));
        });
    });
}
function parseTscErrorCount(output, exitCode) {
    const tsMatches = output.match(/error TS\d+:/g);
    if (tsMatches && tsMatches.length > 0)
        return tsMatches.length;
    return exitCode !== 0 ? 1 : 0;
}
function parseFailedTestCount(output, exitCode) {
    // Vitest summary: "Tests  2 failed | 5 passed" or "Tests  2 failed"
    const vitestTestsMatch = output.match(/Tests\s+(\d+)\s+failed/i);
    if (vitestTestsMatch) {
        return Number.parseInt(vitestTestsMatch[1], 10) || 1;
    }
    const failCountMatch = output.match(/(?:^|\n)#\s*fail\s+(\d+)/i);
    if (failCountMatch) {
        return Number.parseInt(failCountMatch[1], 10) || (exitCode !== 0 ? 1 : 0);
    }
    const errMarkers = output.match(/\n\s*×\s+/g);
    if (errMarkers && errMarkers.length > 0)
        return errMarkers.length;
    return exitCode !== 0 ? 1 : 0;
}
function parseSgViolationCount(output, exitCode) {
    const errMatches = output.match(/^error\[[^\]]+\]:/gm);
    if (errMatches && errMatches.length > 0)
        return errMatches.length;
    return exitCode !== 0 ? 1 : 0;
}
function parseTargetEvalScore(output, metricName) {
    try {
        const startBrace = output.indexOf('{');
        const endBrace = output.lastIndexOf('}');
        if (startBrace >= 0 && endBrace > startBrace) {
            const parsed = JSON.parse(output.slice(startBrace, endBrace + 1));
            const summary = parsed.summary;
            if (metricName && summary && typeof summary[metricName] === 'number') {
                return summary[metricName];
            }
            if (metricName && typeof parsed[metricName] === 'number') {
                return parsed[metricName];
            }
            if (summary && typeof summary.recallAt10 === 'number')
                return summary.recallAt10;
            if (summary && typeof summary.hit3 === 'number')
                return summary.hit3;
            if (typeof parsed.score === 'number')
                return parsed.score;
        }
    }
    catch {
        // Non-JSON output
    }
    if (metricName) {
        const esc = metricName.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
        const m = output.match(new RegExp(`"${esc}"\\s*:\\s*([0-9]+(?:\\.[0-9]+)?)`, 'i'));
        if (m)
            return Number.parseFloat(m[1]);
    }
    return null;
}
function combineCommandOutput(res) {
    const parts = [];
    if (res.stdout.trim())
        parts.push(res.stdout.trim());
    if (res.stderr.trim())
        parts.push(res.stderr.trim());
    return parts.join('\n');
}
/**
 * Staged Worktree-Safe Layer A Machine Verification Runner:
 *  - Stage 1 (Fail-Fast): targeted `tsc --noEmit`, `oracle.testCommand`, `oracle.customCommand`
 *  - Stage 2 (Gated on Stage 1 PASS): `sg scan`, `gitleaks`, conditional `rag-eval`/`eval-routing`, optional `just verify`
 */
async function runLayerAVerification(input) {
    const startedAt = performance.now();
    const commandsExecuted = [];
    const rawErrors = [];
    const diffLines = input.diffLines ?? 0;
    let tscErrors = 0;
    let sgViolations = 0;
    let failedTests = 0;
    let targetEvalScore = null;
    let timedOutOrAborted = Boolean(input.signal?.aborted);
    let stage1Passed = true;
    let failedStage = 'NONE';
    // --- STAGE 1: Targeted tsc + targeted tests / custom oracle ---
    if (input.oracle.tsc && !timedOutOrAborted) {
        const res = await runWorktreeCommand({
            bin: 'tsc',
            args: ['--noEmit'],
            worktreePath: input.worktreePath,
            repoRoot: input.repoRoot,
            signal: input.signal,
            timeoutMs: input.stageTimeoutMs,
            maxOutputBytes: input.maxOutputBytes,
        });
        commandsExecuted.push(res.command);
        if (res.timedOut || res.aborted)
            timedOutOrAborted = true;
        const combined = combineCommandOutput(res);
        const count = parseTscErrorCount(combined, res.exitCode);
        tscErrors += count;
        if (res.exitCode !== 0 || count > 0) {
            stage1Passed = false;
            if (failedStage === 'NONE')
                failedStage = 'STAGE1_TSC';
            if (combined)
                rawErrors.push(`[STAGE1_TSC]\n${combined}`);
        }
    }
    if (input.oracle.testCommand && !timedOutOrAborted) {
        const { bin, args } = parseSafeCommand(input.oracle.testCommand);
        const res = await runWorktreeCommand({
            bin,
            args,
            worktreePath: input.worktreePath,
            repoRoot: input.repoRoot,
            signal: input.signal,
            timeoutMs: input.stageTimeoutMs,
            maxOutputBytes: input.maxOutputBytes,
        });
        commandsExecuted.push(res.command);
        if (res.timedOut || res.aborted)
            timedOutOrAborted = true;
        const combined = combineCommandOutput(res);
        const count = parseFailedTestCount(combined, res.exitCode);
        failedTests += count;
        const score = parseTargetEvalScore(combined, input.oracle.evalThreshold?.metric);
        if (score !== null)
            targetEvalScore = score;
        if (res.exitCode !== 0 || count > 0) {
            stage1Passed = false;
            if (failedStage === 'NONE')
                failedStage = 'STAGE1_TEST';
            if (combined)
                rawErrors.push(`[STAGE1_TEST]\n${combined}`);
        }
    }
    if (input.oracle.customCommand && !timedOutOrAborted) {
        const { bin, args } = parseSafeCommand(input.oracle.customCommand);
        const res = await runWorktreeCommand({
            bin,
            args,
            worktreePath: input.worktreePath,
            repoRoot: input.repoRoot,
            signal: input.signal,
            timeoutMs: input.stageTimeoutMs,
            maxOutputBytes: input.maxOutputBytes,
        });
        commandsExecuted.push(res.command);
        if (res.timedOut || res.aborted)
            timedOutOrAborted = true;
        const combined = combineCommandOutput(res);
        const score = parseTargetEvalScore(combined, input.oracle.evalThreshold?.metric);
        if (score !== null)
            targetEvalScore = score;
        if (res.exitCode !== 0) {
            stage1Passed = false;
            failedTests += 1;
            if (failedStage === 'NONE')
                failedStage = 'STAGE1_CUSTOM';
            if (combined)
                rawErrors.push(`[STAGE1_CUSTOM]\n${combined}`);
        }
    }
    // FAIL FAST ON STAGE 1: Do NOT launch heavy Stage 2 gates when Stage 1 fails or aborts.
    if (!stage1Passed || timedOutOrAborted) {
        if (timedOutOrAborted && rawErrors.length === 0) {
            rawErrors.push('Verification aborted or exceeded deadline_at timeout');
        }
        return {
            passed: false,
            stage1Passed: false,
            stage2Executed: false,
            stage2Passed: false,
            progressVector: {
                tscErrors,
                sgViolations,
                failedTests,
                targetEvalScore,
                diffSize: diffLines,
                diffLines,
            },
            failedStage: failedStage !== 'NONE' ? failedStage : 'STAGE1_TEST',
            rawError: rawErrors.join('\n\n'),
            timedOutOrAborted,
            commandsExecuted,
            ragEvalTriggered: false,
            routingEvalTriggered: false,
            durationMs: Number((performance.now() - startedAt).toFixed(2)),
        };
    }
    // --- STAGE 2: Heavy checks (sg scan, gitleaks, conditional evals, full verify) ---
    let stage2Executed = false;
    let stage2Passed = true;
    let ragEvalTriggered = false;
    let routingEvalTriggered = false;
    const s2 = input.stage2 ?? {};
    const touched = input.touchedPaths ?? [];
    const shouldSg = Boolean(s2.runSgScan ?? input.oracle.sgScan);
    if (shouldSg && (s2.sgCommand || fs_1.default.existsSync(path_1.default.join(input.worktreePath, 'sgconfig.yml')))) {
        stage2Executed = true;
        const parsed = s2.sgCommand ? parseSafeCommand(s2.sgCommand) : { bin: 'sg', args: ['scan'] };
        const res = await runWorktreeCommand({
            bin: parsed.bin,
            args: parsed.args,
            worktreePath: input.worktreePath,
            repoRoot: input.repoRoot,
            signal: input.signal,
            timeoutMs: input.stageTimeoutMs,
            maxOutputBytes: input.maxOutputBytes,
        });
        commandsExecuted.push(res.command);
        if (res.timedOut || res.aborted)
            timedOutOrAborted = true;
        const combined = combineCommandOutput(res);
        const vCount = parseSgViolationCount(combined, res.exitCode);
        sgViolations += vCount;
        if (res.exitCode !== 0 || vCount > 0) {
            stage2Passed = false;
            failedStage = 'STAGE2_SG';
            if (combined)
                rawErrors.push(`[STAGE2_SG]\n${combined}`);
        }
    }
    if (stage2Passed &&
        !timedOutOrAborted &&
        s2.runGitleaks &&
        (s2.gitleaksCommand || fs_1.default.existsSync(path_1.default.join(input.worktreePath, '.gitleaks.toml')))) {
        stage2Executed = true;
        const parsed = s2.gitleaksCommand
            ? parseSafeCommand(s2.gitleaksCommand)
            : { bin: 'gitleaks', args: ['detect', '--source', '.', '--no-git', '--exit-code', '1'] };
        const res = await runWorktreeCommand({
            bin: parsed.bin,
            args: parsed.args,
            worktreePath: input.worktreePath,
            repoRoot: input.repoRoot,
            signal: input.signal,
            timeoutMs: input.stageTimeoutMs,
            maxOutputBytes: input.maxOutputBytes,
        });
        commandsExecuted.push(res.command);
        if (res.timedOut || res.aborted)
            timedOutOrAborted = true;
        if (res.exitCode !== 0) {
            stage2Passed = false;
            failedStage = 'STAGE2_GITLEAKS';
            const combined = combineCommandOutput(res);
            if (combined)
                rawErrors.push(`[STAGE2_GITLEAKS]\n${combined}`);
        }
    }
    const runCondEvals = s2.runConditionalEvals !== false;
    if (stage2Passed && !timedOutOrAborted && runCondEvals && touchesRagSurface(touched)) {
        const scriptPath = path_1.default.join(input.worktreePath, 'evals', 'rag', 'run-eval.ts');
        if (s2.ragEvalCommand || fs_1.default.existsSync(scriptPath)) {
            stage2Executed = true;
            ragEvalTriggered = true;
            const parsed = s2.ragEvalCommand
                ? parseSafeCommand(s2.ragEvalCommand)
                : { bin: 'tsx', args: ['evals/rag/run-eval.ts', '--split', 'dev', '--enforce-gates'] };
            const res = await runWorktreeCommand({
                bin: parsed.bin,
                args: parsed.args,
                worktreePath: input.worktreePath,
                repoRoot: input.repoRoot,
                signal: input.signal,
                timeoutMs: input.stageTimeoutMs,
                maxOutputBytes: input.maxOutputBytes,
            });
            commandsExecuted.push(res.command);
            if (res.timedOut || res.aborted)
                timedOutOrAborted = true;
            const combined = combineCommandOutput(res);
            const score = parseTargetEvalScore(combined, input.oracle.evalThreshold?.metric ?? 'recallAt10');
            if (score !== null)
                targetEvalScore = score;
            if (res.exitCode !== 0) {
                stage2Passed = false;
                failedStage = 'STAGE2_RAG_EVAL';
                if (combined)
                    rawErrors.push(`[STAGE2_RAG_EVAL]\n${combined}`);
            }
        }
    }
    if (stage2Passed && !timedOutOrAborted && runCondEvals && touchesRoutingSurface(touched)) {
        const scriptPath = path_1.default.join(input.worktreePath, 'evals', 'routing', 'run-eval.js');
        if (s2.routingEvalCommand || fs_1.default.existsSync(scriptPath)) {
            stage2Executed = true;
            routingEvalTriggered = true;
            const parsed = s2.routingEvalCommand
                ? parseSafeCommand(s2.routingEvalCommand)
                : { bin: 'node', args: ['evals/routing/run-eval.js'] };
            const res = await runWorktreeCommand({
                bin: parsed.bin,
                args: parsed.args,
                worktreePath: input.worktreePath,
                repoRoot: input.repoRoot,
                signal: input.signal,
                timeoutMs: input.stageTimeoutMs,
                maxOutputBytes: input.maxOutputBytes,
            });
            commandsExecuted.push(res.command);
            if (res.timedOut || res.aborted)
                timedOutOrAborted = true;
            const combined = combineCommandOutput(res);
            const score = parseTargetEvalScore(combined, input.oracle.evalThreshold?.metric ?? 'hit3');
            if (score !== null && targetEvalScore === null)
                targetEvalScore = score;
            if (res.exitCode !== 0) {
                stage2Passed = false;
                failedStage = 'STAGE2_ROUTING_EVAL';
                if (combined)
                    rawErrors.push(`[STAGE2_ROUTING_EVAL]\n${combined}`);
            }
        }
    }
    if (stage2Passed &&
        !timedOutOrAborted &&
        s2.runFullVerify &&
        (s2.fullVerifyCommand || fs_1.default.existsSync(path_1.default.join(input.worktreePath, 'Justfile')))) {
        stage2Executed = true;
        const parsed = s2.fullVerifyCommand
            ? parseSafeCommand(s2.fullVerifyCommand)
            : { bin: 'just', args: ['verify'] };
        const res = await runWorktreeCommand({
            bin: parsed.bin,
            args: parsed.args,
            worktreePath: input.worktreePath,
            repoRoot: input.repoRoot,
            signal: input.signal,
            timeoutMs: input.stageTimeoutMs,
            maxOutputBytes: input.maxOutputBytes,
        });
        commandsExecuted.push(res.command);
        if (res.timedOut || res.aborted)
            timedOutOrAborted = true;
        if (res.exitCode !== 0) {
            stage2Passed = false;
            failedStage = 'STAGE2_FULL_VERIFY';
            const combined = combineCommandOutput(res);
            if (combined)
                rawErrors.push(`[STAGE2_FULL_VERIFY]\n${combined}`);
        }
    }
    // Enforce evalThreshold floor if declared in oracle
    if (stage2Passed &&
        !timedOutOrAborted &&
        input.oracle.evalThreshold &&
        (targetEvalScore === null || targetEvalScore < input.oracle.evalThreshold.minValue)) {
        stage2Passed = false;
        failedStage = 'STAGE2_RAG_EVAL';
        rawErrors.push(`[EVAL_THRESHOLD] Metric "${input.oracle.evalThreshold.metric}" score=${String(targetEvalScore)} below required minValue=${input.oracle.evalThreshold.minValue}`);
    }
    const passed = stage1Passed && stage2Passed && !timedOutOrAborted;
    return {
        passed,
        stage1Passed,
        stage2Executed,
        stage2Passed,
        progressVector: {
            tscErrors,
            sgViolations,
            failedTests,
            targetEvalScore,
            diffSize: diffLines,
            diffLines,
        },
        failedStage: passed ? 'NONE' : failedStage,
        rawError: rawErrors.join('\n\n'),
        timedOutOrAborted,
        commandsExecuted,
        ragEvalTriggered,
        routingEvalTriggered,
        durationMs: Number((performance.now() - startedAt).toFixed(2)),
    };
}
