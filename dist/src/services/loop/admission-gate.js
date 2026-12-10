"use strict";
var __importDefault = (this && this.__importDefault) || function (mod) {
    return (mod && mod.__esModule) ? mod : { "default": mod };
};
Object.defineProperty(exports, "__esModule", { value: true });
exports.evaluateAdmission = evaluateAdmission;
const path_1 = __importDefault(require("path"));
const loop_types_1 = require("./loop-types");
const FORBIDDEN_COMMAND_PATTERNS = [
    { re: /\bgit\s+push\b/i, label: 'git push' },
    { re: /\bgit\s+reset\s+--hard\b/i, label: 'git reset --hard' },
    { re: /\bgit\s+checkout\s+(?:-f|--force)\s+main\b/i, label: 'force checkout main' },
    { re: /\bgit\s+branch\s+-[dD]\s+main\b/i, label: 'delete main branch' },
    { re: /\brm\s+-rf\s+(?:\/|~|\.\.)/i, label: 'destructive rm -rf' },
    { re: /\b(?:DROP\s+(?:TABLE|DATABASE|SCHEMA)|TRUNCATE\s+TABLE)\b/i, label: 'schema drop/truncate' },
];
const ALWAYS_FORBIDDEN_GLOB_PATTERNS = [
    { re: /(?:^|\/)\.env(?:\.|$|\*)/i, label: '.env secret files' },
    { re: /(?:^|\/)\.git(?:\/|$)/i, label: '.git internals' },
    { re: /^\*{1,2}(?:\/\*{1,2})?$/, label: 'unscoped repository-wide wildcard glob' },
];
const SECURITY_GUARDRAIL_GLOB_PATTERNS = [
    { re: /(?:^|\/)\.github(?:\/|$)/i, label: 'CI workflow guardrails (.github)' },
    { re: /(?:^|\/)(?:sgconfig\.ya?ml|ast-rules(?:\/|$)|\.gitleaks[^/]*)/i, label: 'security/AST guardrails' },
    { re: /(?:^|\/)lefthook\.ya?ml$/i, label: 'git hook guardrails' },
];
const VAGUE_SUBJECTIVE_GOAL_RE = /^\s*(?:clean\s+up|make\s+it\s+(?:cleaner|nicer|better)|general\s+refactor|beautify|polish\s+code|improve\s+aesthetics)\b/i;
function hasConcreteMachineOracle(oracle) {
    if (!oracle)
        return false;
    const hasTestCmd = typeof oracle.testCommand === 'string' && oracle.testCommand.trim().length > 0;
    const hasCustomCmd = typeof oracle.customCommand === 'string' && oracle.customCommand.trim().length > 0;
    const hasEval = oracle.evalThreshold !== undefined &&
        typeof oracle.evalThreshold.metric === 'string' &&
        oracle.evalThreshold.metric.trim().length > 0 &&
        Number.isFinite(oracle.evalThreshold.minValue);
    return hasTestCmd || hasCustomCmd || Boolean(oracle.tsc) || Boolean(oracle.sgScan) || hasEval;
}
function normalizeRelativeGlob(rawGlob) {
    const trimmed = rawGlob.trim().replace(/\\/g, '/').replace(/^\.\//, '');
    if (!trimmed) {
        return { ok: false, normalized: '', reason: 'Empty glob entry is not permitted' };
    }
    if (path_1.default.isAbsolute(trimmed) || trimmed.startsWith('/')) {
        return { ok: false, normalized: trimmed, reason: `Absolute path/glob "${rawGlob}" is forbidden` };
    }
    const segments = trimmed.split('/');
    if (segments.some((s) => s === '..')) {
        return { ok: false, normalized: trimmed, reason: `Path traversal ".." in "${rawGlob}" is forbidden` };
    }
    return { ok: true, normalized: trimmed };
}
async function evaluateAdmission(input, options = {}) {
    const goal = typeof input.goal === 'string' ? input.goal.trim() : '';
    if (goal.length < 5) {
        return {
            admitted: false,
            reasonCode: 'HUMAN_REQUIRED',
            message: 'Loop rejected: goal description is empty or under-specified.',
        };
    }
    const profileId = input.profile ?? 'code-fix';
    const profile = loop_types_1.LOOP_PROFILES[profileId];
    if (!profile) {
        return {
            admitted: false,
            reasonCode: 'INVALID_SCOPE',
            message: `Unknown loop profile "${String(input.profile)}".`,
        };
    }
    // 1. Forbidden command/goal checks
    const textToScan = [goal, input.oracle?.testCommand ?? '', input.oracle?.customCommand ?? ''];
    for (const snippet of textToScan) {
        for (const rule of FORBIDDEN_COMMAND_PATTERNS) {
            if (rule.re.test(snippet)) {
                return {
                    admitted: false,
                    reasonCode: 'FORBIDDEN_ACTION',
                    message: `Loop rejected: forbidden autonomous action "${rule.label}" detected.`,
                };
            }
        }
    }
    // 2. Objective machine-verifiable oracle requirement
    if (!hasConcreteMachineOracle(input.oracle)) {
        return {
            admitted: false,
            reasonCode: 'MISSING_ORACLE',
            message: 'HUMAN_REQUIRED: Autonomous loop requires an objective machine-verifiable oracle (testCommand, tsc, sgScan, evalThreshold, or customCommand).',
        };
    }
    if (VAGUE_SUBJECTIVE_GOAL_RE.test(goal) && !input.oracle?.testCommand && !input.oracle?.evalThreshold) {
        return {
            admitted: false,
            reasonCode: 'HUMAN_REQUIRED',
            message: 'HUMAN_REQUIRED: Open-ended subjective cleanup goals without a deterministic failing test or eval metric require human scoping.',
        };
    }
    if (profileId === 'eval-regression' && !input.oracle?.evalThreshold && !input.oracle?.testCommand) {
        return {
            admitted: false,
            reasonCode: 'MISSING_ORACLE',
            message: 'eval-regression profile requires oracle.evalThreshold or an explicit eval testCommand.',
        };
    }
    // 3. Scope & glob allowlist validation
    if (!Array.isArray(input.allowedGlobs) || input.allowedGlobs.length === 0) {
        return {
            admitted: false,
            reasonCode: 'INVALID_SCOPE',
            message: 'Loop rejected: allowedGlobs must specify at least one repo-relative writable path/glob.',
        };
    }
    const normalizedGlobs = [];
    for (const g of input.allowedGlobs) {
        const res = normalizeRelativeGlob(g);
        if (!res.ok) {
            return {
                admitted: false,
                reasonCode: 'INVALID_SCOPE',
                message: res.reason ?? 'Invalid glob',
            };
        }
        for (const forbid of ALWAYS_FORBIDDEN_GLOB_PATTERNS) {
            if (forbid.re.test(res.normalized)) {
                return {
                    admitted: false,
                    reasonCode: 'FORBIDDEN_ACTION',
                    message: `Loop rejected: writable glob "${res.normalized}" targets forbidden surface (${forbid.label}).`,
                };
            }
        }
        if (!input.allowSecurityRuleEdits) {
            for (const secForbid of SECURITY_GUARDRAIL_GLOB_PATTERNS) {
                if (secForbid.re.test(res.normalized)) {
                    return {
                        admitted: false,
                        reasonCode: 'FORBIDDEN_ACTION',
                        message: `Loop rejected: writable glob "${res.normalized}" modifies protected ${secForbid.label} without explicit human approval.`,
                    };
                }
            }
        }
        normalizedGlobs.push(res.normalized);
    }
    // 4. Hard budget bounds
    const maxIterations = input.maxIterations ?? profile.defaultMaxIterations;
    if (!Number.isInteger(maxIterations) || maxIterations < 1 || maxIterations > 8) {
        return {
            admitted: false,
            reasonCode: 'INVALID_BUDGET',
            message: `maxIterations must be an integer in [1, 8]; got ${String(maxIterations)}.`,
        };
    }
    const maxFiles = input.maxFiles ?? profile.defaultMaxFiles;
    if (!Number.isInteger(maxFiles) || maxFiles < 1 || maxFiles > 25) {
        return {
            admitted: false,
            reasonCode: 'INVALID_BUDGET',
            message: `maxFiles must be an integer in [1, 25]; got ${String(maxFiles)}.`,
        };
    }
    const maxChangedLines = input.maxChangedLines ?? profile.defaultMaxChangedLines;
    if (!Number.isInteger(maxChangedLines) || maxChangedLines < 1 || maxChangedLines > 2000) {
        return {
            admitted: false,
            reasonCode: 'INVALID_BUDGET',
            message: `maxChangedLines must be an integer in [1, 2000]; got ${String(maxChangedLines)}.`,
        };
    }
    const deadlineMs = input.deadlineMs ?? 600_000;
    if (!Number.isFinite(deadlineMs) || deadlineMs < 1_000 || deadlineMs > 3_600_000) {
        return {
            admitted: false,
            reasonCode: 'INVALID_BUDGET',
            message: `deadlineMs must be in [1000, 3600000]; got ${String(deadlineMs)}.`,
        };
    }
    const tokenBudget = input.tokenBudget ?? 80_000;
    if (!Number.isInteger(tokenBudget) || tokenBudget < 200 || tokenBudget > 500_000) {
        return {
            admitted: false,
            reasonCode: 'INVALID_BUDGET',
            message: `tokenBudget must be in [200, 500000]; got ${String(tokenBudget)}.`,
        };
    }
    const webCallsCap = input.webCallsCap ?? 3;
    if (!Number.isInteger(webCallsCap) || webCallsCap < 0 || webCallsCap > 10) {
        return {
            admitted: false,
            reasonCode: 'INVALID_BUDGET',
            message: `webCallsCap must be in [0, 10]; got ${String(webCallsCap)}.`,
        };
    }
    // 5. Optional rag_query grounding gate pre-check
    if (options.groundingEvaluator) {
        const grounding = await options.groundingEvaluator(goal);
        if (grounding.decision === 'ABSTAIN') {
            return {
                admitted: false,
                reasonCode: 'ABSTAIN_GROUNDING_FAILED',
                message: `Admission aborted: rag_query returned ABSTAIN for missing internal entities (${(grounding.missingEntities ?? []).join(', ') || 'ungrounded target'}).`,
                missingEntities: grounding.missingEntities ?? [],
            };
        }
    }
    const repoPath = path_1.default.resolve(input.repoPath ?? options.defaultRepoPath ?? process.cwd());
    return {
        admitted: true,
        reasonCode: 'ADMITTED',
        message: 'Admission contract verified.',
        contract: {
            goal,
            profile: profileId,
            repoPath,
            oracle: input.oracle,
            allowedGlobs: normalizedGlobs,
            maxFiles,
            maxChangedLines,
            maxIterations,
            deadlineMs,
            tokenBudget,
            webCallsCap,
        },
    };
}
