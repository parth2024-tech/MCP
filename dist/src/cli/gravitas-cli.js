#!/usr/bin/env node
"use strict";
var __importDefault = (this && this.__importDefault) || function (mod) {
    return (mod && mod.__esModule) ? mod : { "default": mod };
};
Object.defineProperty(exports, "__esModule", { value: true });
exports.normalizeHostToolCall = normalizeHostToolCall;
exports.runGravitasCli = runGravitasCli;
const fs_1 = __importDefault(require("fs"));
const path_1 = __importDefault(require("path"));
const gravitas_policy_1 = require("../services/gravitas/gravitas-policy");
const gravitas_store_1 = require("../services/gravitas/gravitas-store");
const Database = require('better-sqlite3');
const { getAseHome, getRepoRoot } = require('../utils/ase-home');
const READ_ONLY_HOST_TOOLS = new Set([
    'view_file',
    'read_file',
    'grep_search',
    'find_by_name',
    'list_dir',
    'view_file_outline',
    'view_code_item',
    'rag_query',
    'search_tools',
]);
const WRITE_HOST_TOOLS = new Set([
    'write_to_file',
    'replace_file_content',
    'multi_replace_file_content',
    'write_file',
    'edit_file',
]);
const EXECUTE_HOST_TOOLS = new Set(['run_command', 'bash', 'shell', 'exec']);
function extractPathsFromArgs(args) {
    const candidates = [
        args.TargetFile,
        args.AbsolutePath,
        args.Path,
        args.path,
        args.file_path,
        args.filePath,
    ];
    const paths = [];
    for (const c of candidates) {
        if (typeof c === 'string' && c.trim()) {
            paths.push(c.trim());
        }
    }
    if (Array.isArray(args.paths)) {
        for (const p of args.paths) {
            if (typeof p === 'string' && p.trim())
                paths.push(p.trim());
        }
    }
    return Array.from(new Set(paths));
}
function normalizeHostToolCall(toolName, args = {}) {
    if (WRITE_HOST_TOOLS.has(toolName)) {
        return {
            tool: toolName,
            kind: 'write',
            mutation: 'scoped',
            paths: extractPathsFromArgs(args),
            args,
        };
    }
    if (EXECUTE_HOST_TOOLS.has(toolName)) {
        const cmd = typeof args.CommandLine === 'string'
            ? args.CommandLine
            : typeof args.command === 'string'
                ? args.command
                : '';
        return {
            tool: toolName,
            kind: 'execute',
            mutation: 'none',
            paths: extractPathsFromArgs(args),
            command: cmd,
            args,
        };
    }
    if (READ_ONLY_HOST_TOOLS.has(toolName)) {
        return {
            tool: toolName,
            kind: 'read',
            mutation: 'none',
            paths: extractPathsFromArgs(args),
            args,
        };
    }
    // Fail-closed for unknown tools
    return {
        tool: toolName,
        kind: 'execute',
        mutation: 'scoped',
        paths: extractPathsFromArgs(args),
        args,
    };
}
function readStdinJson() {
    if (process.stdin.isTTY) {
        return {};
    }
    try {
        const raw = fs_1.default.readFileSync(0, 'utf8').trim();
        if (!raw)
            return {};
        return JSON.parse(raw);
    }
    catch {
        return { __malformed: true };
    }
}
function parseFlag(argv, flag) {
    const idx = argv.indexOf(flag);
    if (idx !== -1 && idx + 1 < argv.length) {
        return argv[idx + 1];
    }
    return undefined;
}
function resolveContractId(store, argv, payload) {
    const explicit = parseFlag(argv, '--contract') ||
        payload.contract_id ||
        process.env.GRAVITAS_CONTRACT_ID;
    if (explicit)
        return explicit;
    const sessionKey = payload.conversation_id || payload.session_id;
    if (sessionKey) {
        const match = store
            .listContracts(50)
            .find((c) => c.session_id === sessionKey);
        if (match)
            return match.contract_id;
    }
    return null;
}
async function runGravitasCli(argv) {
    const subcommand = argv[0];
    if (!subcommand || subcommand === '--help' || subcommand === '-h') {
        process.stdout.write(JSON.stringify({
            usage: 'gravitas <guard|stop-gate|decide|contract|verify> [options]',
        }) + '\n');
        return 0;
    }
    const aseHome = getAseHome();
    fs_1.default.mkdirSync(aseHome, { recursive: true });
    const dbPath = path_1.default.join(aseHome, 'orchestration.db');
    const rawDb = new Database(dbPath);
    rawDb.pragma('journal_mode = WAL');
    rawDb.pragma('busy_timeout = 5000');
    try {
        const anchorLogPath = process.env.GRAVITAS_ANCHOR_LOG;
        const store = new gravitas_store_1.GravitasStore(rawDb, anchorLogPath ? { anchorLogPath } : {});
        if (subcommand === 'decide') {
            const rawSignals = parseFlag(argv, '--signals') || '{}';
            const signals = JSON.parse(rawSignals);
            const decision = (0, gravitas_policy_1.decidePlanningPolicy)(signals);
            process.stdout.write(JSON.stringify(decision, null, 2) + '\n');
            return 0;
        }
        if (subcommand === 'guard') {
            const payload = readStdinJson();
            if (payload.__malformed) {
                process.stdout.write(JSON.stringify({
                    decision: 'deny',
                    reason: 'Malformed JSON input on stdin (fail-closed).',
                    reason_code: 'MALFORMED_HOOK_INPUT',
                }) + '\n');
                return 2;
            }
            const toolFlag = parseFlag(argv, '--tool');
            const cmdFlag = parseFlag(argv, '--command');
            const pathsFlag = parseFlag(argv, '--paths');
            const kindFlag = parseFlag(argv, '--kind');
            const mutationFlag = parseFlag(argv, '--mutation');
            const toolName = toolFlag || payload.toolCall?.name || payload.tool_name || '';
            const toolArgs = payload.toolCall?.args ||
                payload.tool_input ||
                (cmdFlag ? { command: cmdFlag } : {});
            if (!toolName) {
                process.stdout.write(JSON.stringify({
                    decision: 'deny',
                    reason: 'Missing tool name in guard input (fail-closed).',
                    reason_code: 'MISSING_TOOL_NAME',
                }) + '\n');
                return 2;
            }
            const action = kindFlag
                ? {
                    tool: toolName,
                    kind: kindFlag,
                    mutation: mutationFlag ?? 'none',
                    paths: pathsFlag ? pathsFlag.split(',').map((s) => s.trim()).filter(Boolean) : extractPathsFromArgs(toolArgs),
                    command: cmdFlag,
                    args: toolArgs,
                }
                : normalizeHostToolCall(toolName, toolArgs);
            const contractId = resolveContractId(store, argv, payload);
            if (!contractId) {
                if (action.kind === 'read' && action.mutation === 'none') {
                    process.stdout.write(JSON.stringify({
                        decision: 'allow',
                        reason: 'Read-only action allowed prior to contract creation.',
                        reason_code: 'ALLOWED_READ_NO_CONTRACT',
                    }) + '\n');
                    return 0;
                }
                process.stdout.write(JSON.stringify({
                    decision: 'deny',
                    reason: 'No active GRAVITAS contract found for mutating/execute action (fail-closed).',
                    reason_code: 'MISSING_CONTRACT',
                }) + '\n');
                return 2;
            }
            const contract = store.getContract(contractId);
            if (!contract) {
                process.stdout.write(JSON.stringify({
                    decision: 'deny',
                    reason: `Contract not found: ${contractId} (fail-closed).`,
                    reason_code: 'MISSING_CONTRACT',
                }) + '\n');
                return 2;
            }
            // Automatically ground server-verified file reads when read tools run through the hook
            if (action.kind === 'read' && action.mutation === 'none' && action.paths.length > 0) {
                for (const p of action.paths) {
                    const resolved = (0, gravitas_policy_1.canonicalizePath)(p, contract.repo_root);
                    if (fs_1.default.existsSync(resolved)) {
                        store.appendEvidence({
                            contract_id: contract.contract_id,
                            kind: 'read',
                            target_paths: [p],
                            file_sha256: (0, gravitas_policy_1.computeFileSha256)(resolved),
                        });
                    }
                }
                process.stdout.write(JSON.stringify({
                    decision: 'allow',
                    reason: 'File read grounded in GRAVITAS evidence ledger.',
                    reason_code: 'ALLOWED_READ_GROUNDED',
                }) + '\n');
                return 0;
            }
            const result = (0, gravitas_policy_1.evaluateAction)({
                action,
                mode: contract.mode,
                allowedWriteScope: contract.allowed_write_scope,
                forbiddenScope: contract.forbidden_scope,
                readFileHashes: store.getReadFileHashes(contract.contract_id),
                failedFingerprints: store.getActiveFailedFingerprints(contract.contract_id),
                repoRoot: contract.repo_root,
            });
            process.stdout.write(JSON.stringify(result) + '\n');
            return result.decision === 'deny' ? 2 : 0;
        }
        if (subcommand === 'stop-gate') {
            const payload = readStdinJson();
            const contractId = resolveContractId(store, argv, payload);
            if (!contractId) {
                process.stdout.write(JSON.stringify({
                    decision: 'allow',
                    reason: 'No active GRAVITAS contract.',
                }) + '\n');
                return 0;
            }
            const receipt = store.evaluateCompletionGate(contractId);
            if (receipt.verdict === 'PASS') {
                process.stdout.write(JSON.stringify({
                    decision: 'allow',
                    reason: receipt.formatted_verdict,
                    receipt,
                }) + '\n');
                return 0;
            }
            process.stdout.write(JSON.stringify({
                decision: 'continue',
                reason: receipt.formatted_verdict,
                receipt,
            }) + '\n');
            return 2;
        }
        if (subcommand === 'contract') {
            const action = argv[1];
            if (action === 'create') {
                const objective = parseFlag(argv, '--objective');
                if (!objective) {
                    process.stderr.write('--objective is required\n');
                    return 1;
                }
                const mode = (parseFlag(argv, '--mode') || 'implement');
                const scopeRaw = parseFlag(argv, '--scope') || '';
                const allowedScope = scopeRaw
                    .split(',')
                    .map((s) => s.trim())
                    .filter(Boolean);
                const repoRoot = parseFlag(argv, '--repo') || getRepoRoot();
                const contract = store.createContract({
                    contract_id: parseFlag(argv, '--contract'),
                    session_id: parseFlag(argv, '--session'),
                    objective,
                    mode,
                    allowed_write_scope: allowedScope,
                    repo_root: path_1.default.resolve(repoRoot),
                });
                process.stdout.write(JSON.stringify({ success: true, contract }, null, 2) + '\n');
                return 0;
            }
            if (action === 'get') {
                const id = parseFlag(argv, '--contract');
                const contract = id ? store.getContract(id) : null;
                process.stdout.write(JSON.stringify({ success: Boolean(contract), contract }, null, 2) + '\n');
                return contract ? 0 : 1;
            }
        }
        process.stderr.write(`Unknown subcommand: ${subcommand}\n`);
        return 1;
    }
    finally {
        rawDb.close();
    }
}
if (require.main === module) {
    runGravitasCli(process.argv.slice(2))
        .then((code) => process.exit(code))
        .catch((err) => {
        const msg = err instanceof Error ? err.message : String(err);
        process.stderr.write(`gravitas-cli error: ${msg}\n`);
        process.exit(1);
    });
}
