/**
 * ASE Project System Prompt Generator v3
 *
 * Finds .ase-project.json (bounded upward walk), validates it against a
 * declarative recursive schema, sanitizes every value, and renders a
 * deterministic markdown system prompt.
 *
 * Requires Node >= 16.9 (Object.hasOwn).
 *
 * Result contract (backward compatible: failures still carry `error`):
 *   success: { ok: true,  config_path, project_name, prompt,
 *              prompt_token_estimate, validation, warnings }
 *   failure: { ok: false, code, error, [validation], [hint], [template] }
 *   codes:   NOT_FOUND | FILE_TOO_LARGE | READ_FAILED | INVALID_JSON |
 *            INVALID_SCHEMA | INTERNAL
 */
'use strict';
const fs = require('fs').promises;
const path = require('path');
const { getRepoRoot } = require('../utils/ase-home');
const { logger } = require('../utils/logger');
const PROJECT_CONFIG_FILE = '.ase-project.json';
const REPORT_TOOL = 'get_skill_session_report';
const LIMITS = Object.freeze({
    maxFileBytes: 256 * 1024,
    maxItems: 100,
    maxItemChars: 500,
    maxDescriptionChars: 2000,
    defaultPromptTokens: 4000,
});
const SEMVER = /^\d+\.\d+\.\d+(?:[-+][0-9A-Za-z.-]+)*$/;
// ─────────────────────────────────────────────────────────────
// Schema (recursive; nested objects and array items are validated)
// ─────────────────────────────────────────────────────────────
const S = (description = '', o = {}) => ({ type: 'string', description, ...o });
const SC = (description = '', o = {}) => ({ type: 'scalar', description, ...o }); // string | number
const B = (description = '', o = {}) => ({ type: 'boolean', description, ...o });
const A = (items, description = '', o = {}) => ({ type: 'array', items, description, ...o });
const O = (shape, description = '', o = {}) => ({ type: 'object', shape, description, ...o });
const D = (values, description = '', o = {}) => ({ type: 'object', values, description, ...o }); // free-key map
const SCHEMA = {
    name: S('Project name (e.g. "my-saas-app")', { required: true, maxChars: 100 }),
    version: S('Semantic version (e.g. "1.2.0")', { warnPattern: SEMVER, warnMessage: 'is not a semantic version (e.g. "1.2.0")' }),
    description: S('One-paragraph project description', { required: true, maxChars: LIMITS.maxDescriptionChars }),
    tech_stack: A(S(), 'Each technology and its version', { required: true }),
    conventions: A(S(), 'Coding convention strings', { required: true }),
    architecture_patterns: A(S(), 'Architecture patterns in use'),
    file_structure: D(S(), 'Map of directory -> purpose'),
    testing_strategy: O({ framework: S(), coverage_target: SC(), patterns: A(S()) }, '{framework, coverage_target, patterns}'),
    deployment: O({ platform: S(), branch_strategy: S(), environments: A(S()) }, '{platform, branch_strategy, environments}'),
    sprint_focus: S('Current sprint goal', { maxChars: LIMITS.maxItemChars }),
    sprint_skills: A(S(), 'Skills relevant to the current sprint'),
    never_do: A(S(), 'Hard constraints the AI must never violate', { required: true }),
    preferred_patterns: A(S(), 'Patterns the AI should prefer'),
    agent_skills: O({
        directory: S(),
        default_skills: A(S()),
        mandatory_skills: D(S(), 'Map of work area -> skill name'),
        session_reporting_preference: B(),
    }, 'Agent Skills Pack configuration'),
};
// ─────────────────────────────────────────────────────────────
// Errors
// ─────────────────────────────────────────────────────────────
class ConfigError extends Error {
    constructor(code, message, extra = {}) {
        super(message);
        this.code = code;
        this.extra = extra;
    }
    toResult() {
        return { ok: false, code: this.code, error: this.message, ...this.extra };
    }
}
// ─────────────────────────────────────────────────────────────
// Validation
// ─────────────────────────────────────────────────────────────
const isPlainObject = (v) => v !== null && typeof v === 'object' && !Array.isArray(v);
const kind = (v) => (v === null ? 'null' : Array.isArray(v) ? 'array' : typeof v);
function levenshtein(a, b) {
    const dp = Array.from({ length: b.length + 1 }, (_, j) => j);
    for (let i = 1; i <= a.length; i++) {
        let prev = dp[0];
        dp[0] = i;
        for (let j = 1; j <= b.length; j++) {
            const tmp = dp[j];
            dp[j] = Math.min(dp[j] + 1, dp[j - 1] + 1, prev + (a[i - 1] === b[j - 1] ? 0 : 1));
            prev = tmp;
        }
    }
    return dp[b.length];
}
function closest(key, candidates) {
    let best = null;
    let bestDistance = 3; // suggest only within edit distance 2
    for (const c of candidates) {
        const d = levenshtein(key.toLowerCase(), c.toLowerCase());
        if (d < bestDistance) {
            best = c;
            bestDistance = d;
        }
    }
    return best;
}
function warnUnknownKeys(obj, shape, at, warnings) {
    const valid = Object.keys(shape);
    for (const key of Object.keys(obj)) {
        if (key.startsWith('_'))
            continue; // _meta / _comment fields are intentionally ignored
        if (Object.hasOwn(shape, key))
            continue;
        const guess = closest(key, valid);
        const where = at ? `${at}.${key}` : key;
        warnings.push(`Unrecognized field "${where}"` +
            (guess ? ` — did you mean "${at ? `${at}.` : ''}${guess}"?` : ` (valid: ${valid.join(', ')})`));
    }
}
function checkFields(obj, shape, at, issues) {
    for (const [field, rule] of Object.entries(shape)) {
        const where = at ? `${at}.${field}` : field;
        const value = Object.hasOwn(obj, field) ? obj[field] : undefined;
        if (value === undefined || value === null) {
            if (rule.required) {
                issues.errors.push(`Missing required field "${where}"${rule.description ? `: ${rule.description}` : ''}`);
            }
            continue;
        }
        check(value, rule, where, issues);
    }
}
function check(value, rule, at, issues) {
    const { errors, warnings } = issues;
    switch (rule.type) {
        case 'string': {
            if (typeof value !== 'string') {
                errors.push(`"${at}" must be a string, got ${kind(value)}`);
                return;
            }
            if (!value.trim()) {
                (rule.required ? errors : warnings).push(`"${at}" is empty`);
                return;
            }
            const max = rule.maxChars ?? LIMITS.maxItemChars;
            if (value.length > max)
                errors.push(`"${at}" is ${value.length} chars (max ${max})`);
            if (rule.warnPattern && !rule.warnPattern.test(value))
                warnings.push(`"${at}" ${rule.warnMessage}`);
            return;
        }
        case 'scalar':
            if (typeof value !== 'string' && typeof value !== 'number') {
                errors.push(`"${at}" must be a string or number, got ${kind(value)}`);
            }
            return;
        case 'boolean':
            if (typeof value !== 'boolean')
                errors.push(`"${at}" must be true or false, got ${kind(value)}`);
            return;
        case 'array': {
            if (!Array.isArray(value)) {
                errors.push(`"${at}" must be an array, got ${kind(value)}`);
                return;
            }
            if (value.length === 0) {
                if (rule.minItems && value.length < rule.minItems) {
                    errors.push(`"${at}" must have at least ${rule.minItems} item${rule.minItems === 1 ? '' : 's'}`);
                }
                else {
                    warnings.push(`"${at}" is an empty array — consider populating it`);
                }
                return;
            }
            if (value.length > LIMITS.maxItems) {
                errors.push(`"${at}" has ${value.length} items (max ${LIMITS.maxItems})`);
                return;
            }
            if (rule.items) {
                value.forEach((item, i) => check(item, rule.items, `${at}[${i}]`, issues));
            }
            return;
        }
        case 'object': {
            if (!isPlainObject(value)) {
                errors.push(`"${at}" must be an object, got ${kind(value)}`);
                return;
            }
            if (rule.shape) {
                checkFields(value, rule.shape, at, issues);
                warnUnknownKeys(value, rule.shape, at, warnings);
            }
            else if (rule.values) {
                const entries = Object.entries(value);
                if (entries.length > LIMITS.maxItems) {
                    errors.push(`"${at}" has ${entries.length} entries (max ${LIMITS.maxItems})`);
                    return;
                }
                for (const [k, v] of entries)
                    check(v, rule.values, `${at}.${k}`, issues);
            }
            return;
        }
        default:
            errors.push(`Internal: unknown schema type "${rule.type}" at "${at}"`);
    }
}
/** @returns {{ valid: boolean, errors: string[], warnings: string[] }} */
function validateConfig(config) {
    const issues = { errors: [], warnings: [] };
    if (!isPlainObject(config)) {
        issues.errors.push(`Config root must be a JSON object, got ${kind(config)}`);
    }
    else {
        checkFields(config, SCHEMA, '', issues);
        warnUnknownKeys(config, SCHEMA, '', issues.warnings);
    }
    return { valid: issues.errors.length === 0, ...issues };
}
// ─────────────────────────────────────────────────────────────
// Config discovery (bounded, symlink-safe, includes filesystem root)
// ─────────────────────────────────────────────────────────────
async function statOrNull(p) {
    try {
        return await fs.stat(p);
    }
    catch (err) {
        if (err.code !== 'ENOENT' && err.code !== 'ENOTDIR') {
            logger.warn('PromptGenerator', `Access check failed for ${p}: ${err.message}`);
        }
        return null;
    }
}
async function safeRealpath(p) {
    try {
        return await fs.realpath(p);
    }
    catch {
        return p;
    }
}
function isWithin(root, target) {
    const rel = path.relative(root, target);
    return rel === '' || (rel !== '..' && !rel.startsWith(`..${path.sep}`) && !path.isAbsolute(rel));
}
async function loadAllowedRoots() {
    const entries = (process.env.ASE_ALLOWED_DIRS || '').split(',').map((s) => s.trim()).filter(Boolean);
    return Promise.all(entries.map((e) => safeRealpath(path.resolve(e))));
}
/**
 * Walks upward from startDir. Stops at: a repo root (.git), the filesystem
 * root (which IS checked), or the edge of ASE_ALLOWED_DIRS.
 */
async function findProjectConfig(startDir = process.cwd(), { stopAtGitRoot = true } = {}) {
    const allowed = await loadAllowedRoots();
    const inside = (p) => allowed.length === 0 || allowed.some((r) => isWithin(r, p));
    let dir = await safeRealpath(path.resolve(startDir));
    if (!inside(dir)) {
        logger.warn('PromptGenerator', `Start directory ${dir} is outside ASE_ALLOWED_DIRS`);
        return null;
    }
    for (;;) {
        if (!inside(dir))
            return null;
        const candidate = path.join(dir, PROJECT_CONFIG_FILE);
        const st = await statOrNull(candidate);
        if (st && st.isFile()) {
            const real = await safeRealpath(candidate); // a symlinked config must not escape the allowed roots
            if (inside(real))
                return real;
            logger.warn('PromptGenerator', `Ignoring ${candidate}: resolves outside ASE_ALLOWED_DIRS`);
        }
        if (stopAtGitRoot && (await statOrNull(path.join(dir, '.git'))))
            return null;
        const parent = path.dirname(dir);
        if (parent === dir)
            return null; // reached filesystem root after checking it
        dir = parent;
    }
}
async function loadConfig(file) {
    let st;
    try {
        st = await fs.stat(file);
    }
    catch (err) {
        throw new ConfigError('READ_FAILED', `Cannot read ${file}: ${err.message}`);
    }
    if (st.size > LIMITS.maxFileBytes) {
        throw new ConfigError('FILE_TOO_LARGE', `${file} is ${st.size} bytes (max ${LIMITS.maxFileBytes})`);
    }
    let raw;
    try {
        raw = await fs.readFile(file, 'utf8');
    }
    catch (err) {
        throw new ConfigError('READ_FAILED', `Cannot read ${file}: ${err.message}`);
    }
    if (raw.charCodeAt(0) === 0xfeff)
        raw = raw.slice(1); // UTF-8 BOM (common from Windows editors)
    try {
        return JSON.parse(raw);
    }
    catch (err) {
        throw new ConfigError('INVALID_JSON', `Invalid JSON in ${file}: ${err.message}`);
    }
}
// ─────────────────────────────────────────────────────────────
// Sanitization — config text lands in a SYSTEM prompt, so it must not be
// able to forge headings, close blockquotes, or smuggle hidden characters.
// ─────────────────────────────────────────────────────────────
const HIDDEN_CHARS = /[\u0000-\u0008\u000E-\u001F\u007F-\u009F\u200B-\u200F\u202A-\u202E\u2066-\u2069\uFEFF]/g;
/** Single-line, control/bidi/zero-width stripped, whitespace collapsed. */
const clean = (v) => String(v).replace(HIDDEN_CHARS, '').replace(/\s+/g, ' ').trim();
const cleanCode = (v) => clean(v).replace(/`/g, '').replace(/\/+$/, '');
/** Heuristic: ~4 chars/token for ASCII, ~1 token/char for everything else. */
function estimateTokens(text) {
    let ascii = 0;
    let other = 0;
    for (const ch of text)
        (ch.codePointAt(0) < 128 ? ascii++ : other++);
    return Math.ceil(ascii / 4 + other);
}
// ─────────────────────────────────────────────────────────────
// Rendering
// ─────────────────────────────────────────────────────────────
function renderPrompt(c) {
    const out = [];
    const add = (title, body) => { if (body.length)
        out.push(`## ${title}`, ...body, ''); };
    const bullets = (items = []) => items.map((x) => `- ${clean(x)}`);
    const has = (v) => v !== undefined && v !== null && v !== '';
    out.push(`# Project: ${clean(c.name)}`);
    if (c.version)
        out.push(`Version: ${clean(c.version)}`);
    out.push('');
    add('Communication & Engineering Standard', [
        '> Operate with ruthless intellectual honesty and surgical precision. Zero sycophancy, zero corporate pleasantries, zero conversational filler. Expose architectural flaws immediately. Deliver only battle-tested, production-grade, hardened implementations with rigorous error boundaries and strict types.',
    ]);
    if (c.sprint_focus) {
        const body = [`> ${clean(c.sprint_focus)}`];
        if (c.sprint_skills?.length)
            body.push('', `Relevant sprint skills: ${c.sprint_skills.map(clean).join(', ')}`);
        add('Current Sprint Focus', body);
    }
    add('Description', [clean(c.description)]);
    add('Tech Stack', bullets(c.tech_stack));
    add('Coding Conventions', bullets(c.conventions));
    add('Architecture Patterns', bullets(c.architecture_patterns));
    add('File Structure', Object.entries(c.file_structure ?? {}).map(([dir, purpose]) => `- \`${cleanCode(dir)}/\`: ${clean(purpose)}`));
    const ts = c.testing_strategy ?? {};
    add('Testing Strategy', [
        ...(has(ts.framework) ? [`- Framework: ${clean(ts.framework)}`] : []),
        ...(has(ts.coverage_target) ? [`- Coverage target: ${clean(ts.coverage_target)}`] : []),
        ...bullets(ts.patterns),
    ]);
    const dep = c.deployment ?? {};
    add('Deployment', [
        ...(has(dep.platform) ? [`- Platform: ${clean(dep.platform)}`] : []),
        ...(has(dep.branch_strategy) ? [`- Branch strategy: ${clean(dep.branch_strategy)}`] : []),
        ...(dep.environments?.length ? [`- Environments: ${dep.environments.map(clean).join(', ')}`] : []),
    ]);
    add('Hard Constraints', [
        '> Non-negotiable. If a request conflicts with one of these, say so instead of complying.',
        ...bullets(c.never_do),
    ]);
    add('Preferred Patterns', bullets(c.preferred_patterns));
    const a = c.agent_skills ?? {};
    const workflow = [];
    if (a.directory)
        workflow.push(`- Skills directory: ${clean(a.directory)}`);
    if (a.default_skills?.length)
        workflow.push(`- Default skills to load: ${a.default_skills.map(clean).join(', ')}`);
    for (const [area, skill] of Object.entries(a.mandatory_skills ?? {})) {
        workflow.push(`- When working on ${clean(area)}: use skill ${clean(skill)}`);
    }
    if (typeof a.session_reporting_preference === 'boolean') {
        workflow.push(a.session_reporting_preference ? `- Call ${REPORT_TOOL} at session end` : '- Session reporting: off');
    }
    add('Agent Workflow', workflow);
    return `${out.join('\n').trimEnd()}\n`;
}
// ─────────────────────────────────────────────────────────────
// Public API
// ─────────────────────────────────────────────────────────────
/**
 * @param {string} [projectDir]
 * @param {{ maxPromptTokens?: number, stopAtGitRoot?: boolean }} [options]
 */
async function generateProjectPrompt(projectDir, options = {}) {
    try {
        const configPath = await findProjectConfig(projectDir, options);
        if (!configPath) {
            throw new ConfigError('NOT_FOUND', `No ${PROJECT_CONFIG_FILE} found. Create one in your project root.`, {
                hint: 'Run "ase-init" in your project directory to auto-generate one.',
                template: getConfigTemplate(),
            });
        }
        const config = await loadConfig(configPath);
        const validation = validateConfig(config);
        if (!validation.valid) {
            throw new ConfigError('INVALID_SCHEMA', `Schema validation failed for ${configPath}: ${validation.errors.join('; ')}`, { validation, hint: 'Fix the listed errors, then retry.' });
        }
        const prompt = renderPrompt(config);
        const tokens = estimateTokens(prompt);
        const budget = options.maxPromptTokens ?? LIMITS.defaultPromptTokens;
        const warnings = [...validation.warnings];
        if (tokens > budget) {
            warnings.push(`Generated prompt is ~${tokens} tokens, over the ${budget}-token budget — trim the config`);
        }
        return {
            ok: true,
            config_path: configPath,
            project_name: clean(config.name),
            prompt,
            prompt_token_estimate: tokens,
            validation: { ...validation, warnings },
            warnings,
        };
    }
    catch (err) {
        if (err instanceof ConfigError)
            return err.toResult();
        logger.warn('PromptGenerator', `Unexpected failure: ${err.stack || err.message}`);
        return { ok: false, code: 'INTERNAL', error: `Unexpected error: ${err.message}` };
    }
}
// ─────────────────────────────────────────────────────────────
// Starter template — generic and portable. Personal/workstation rules
// (OS governance, favourite CLIs, etc.) belong in a user-level config.
// ─────────────────────────────────────────────────────────────
function defaultSkillsDirectory() {
    try {
        const abs = path.join(getRepoRoot(__dirname), 'skills');
        const rel = path.relative(process.cwd(), abs);
        return (path.isAbsolute(rel) ? abs : rel).split(path.sep).join('/');
    }
    catch {
        return undefined; // omitted from the template rather than failing it
    }
}
function getConfigTemplate() {
    return {
        name: 'my-project',
        version: '1.0.0',
        description: 'One-paragraph description of what this project does and who it serves.',
        tech_stack: [
            'Next.js 15 (App Router)',
            'TypeScript 5.5',
            'PostgreSQL 16 via Drizzle ORM',
            'Tailwind CSS v4',
            'Vercel',
        ],
        conventions: [
            'Use named exports; default exports only where Next.js requires them (page, layout, loading, error, not-found, template)',
            'Database queries live exclusively in src/lib/db/*.ts',
            'API routes use Route Handlers under src/app/api/**/route.ts',
            'Zod schemas validate all external input',
            'Enforce the Mandatory Elite Brutal Engineering Communication Law: direct, blunt, zero-fluff responses with production-grade systems engineering rigor and top-tier implementations.',
        ],
        architecture_patterns: [
            'Server Components for data fetching; Client Components only for interactivity',
            'Repository pattern for database access',
            'Feature-based folders under src/features',
        ],
        file_structure: {
            'src/app': 'Next.js App Router pages and layouts',
            'src/features': 'Feature modules with co-located components, hooks, and types',
            'src/lib': 'Shared utilities, database client, auth helpers',
            'src/components/ui': 'Reusable UI primitives',
            tests: 'Test files mirroring src/',
        },
        testing_strategy: {
            framework: 'Vitest + React Testing Library',
            coverage_target: '80%',
            patterns: [
                'Unit tests for utility functions',
                'Integration tests for API routes',
                'Component tests for interactive UI',
            ],
        },
        deployment: {
            platform: 'Vercel',
            branch_strategy: 'main -> production, dev -> preview',
            environments: ['development', 'staging', 'production'],
        },
        sprint_focus: 'Build the onboarding flow with email verification and profile setup.',
        sprint_skills: ['security-and-hardening', 'api-and-interface-design', 'test-driven-development'],
        never_do: [
            'Never fetch initial page data in useEffect; use Server Components',
            'Never commit secrets; use untracked env files or the platform secret store',
            'Never use inline styles; use Tailwind classes',
            'Never use the `any` type; use explicit types or narrow `unknown`',
            'Never put database queries in React components',
            'Never commit or push without a clean secret scan (gitleaks protect --staged)',
            'Never use sycophantic, apologetic, or conversational filler (\'Certainly!\', \'I\\\'d be glad to help\', \'Apologies for the oversight\') — be brutally direct and technically surgical',
            'Never provide toy solutions, pseudocode, or half-baked implementations with missing error handling or TODO comments — every solution must be elite-tier, hardened, and production-ready',
        ],
        preferred_patterns: [
            'Zod for all schema validation',
            'Drizzle ORM for all database access',
            'Server Actions for mutations',
            'next/image for all images',
            'Keep responses concise and high-signal; no unsolicited recaps',
            'Provide elite-tier, hardened systems-level implementations with explicit boundary typing, deterministic resource cleanup, and full error handling',
        ],
        agent_skills: {
            ...(defaultSkillsDirectory() ? { directory: defaultSkillsDirectory() } : {}),
            default_skills: ['using-agent-skills', 'context-engineering', 'secret-guard'],
            mandatory_skills: {
                api: 'contract-first-api',
                auth: 'security-and-hardening',
                'frontend/ui': 'anti-vibe-design',
                architecture: 'adr-architecture',
                secrets: 'secret-guard',
            },
            session_reporting_preference: true,
        },
    };
}
module.exports = {
    generateProjectPrompt,
    findProjectConfig,
    getConfigTemplate,
    validateConfig,
    estimateTokens,
    SCHEMA,
    LIMITS,
};
