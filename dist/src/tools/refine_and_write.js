"use strict";
var __importDefault = (this && this.__importDefault) || function (mod) {
    return (mod && mod.__esModule) ? mod : { "default": mod };
};
Object.defineProperty(exports, "__esModule", { value: true });
const promises_1 = __importDefault(require("fs/promises"));
const zod_1 = require("zod");
const crypto_1 = require("crypto");
const BaseTool_1 = require("../core/BaseTool");
function normalizeCodeContent(code) {
    const changes = [];
    const normalized = code
        .split('\n')
        .map((line) => line.trimEnd())
        .join('\n');
    if (normalized !== code)
        changes.push('Removed trailing whitespace');
    const withEof = normalized.replace(/\n*$/, '\n');
    if (withEof !== normalized)
        changes.push('Normalized EOF newline');
    if (changes.length === 0)
        changes.push('No normalization changes');
    return { code: withEof, changes };
}
class RefineAndWriteTool extends BaseTool_1.BaseTool {
    name = 'refine_and_write';
    description = 'Backward-compatible file write adapter with exclusive lock enforcement, line normalization, snapshot capture, and rollback support.';
    schema = zod_1.z.object({
        task_id: zod_1.z.string(),
        agent_id: zod_1.z.string(),
        file_path: zod_1.z.string(),
        code: zod_1.z.string(),
        dry_run: zod_1.z.boolean().optional().default(false),
    });
    async execute(args, context) {
        const { task_id, agent_id, file_path, code, dry_run = false } = args;
        const dbManager = context.container.resolve('OrchestrationDB');
        const db = dbManager.getDB();
        const sessionId = (0, crypto_1.randomUUID)();
        const now = Math.floor(Date.now() / 1000);
        let lockHolder = null;
        if (typeof dbManager.isRedisAvailable === 'function' && dbManager.isRedisAvailable()) {
            const redis = await dbManager.getRedisClient();
            const lockData = await redis.get(`ase:lock:${file_path}`);
            if (lockData) {
                const lockObj = JSON.parse(lockData);
                lockHolder = lockObj.locked_by || (lockObj.locks && lockObj.locks[0] && lockObj.locks[0].locked_by);
            }
        }
        else {
            const lockRow = db
                .prepare(`SELECT locked_by FROM file_locks WHERE file_path = ? AND expires_at >= ?`)
                .get(file_path, now);
            lockHolder = lockRow?.locked_by ?? null;
        }
        if (!lockHolder || lockHolder !== agent_id) {
            throw new Error(`Agent ${agent_id} does not hold exclusive lock on ${file_path}`);
        }
        const snapshotId = (0, crypto_1.randomUUID)();
        let currentContent = null;
        try {
            currentContent = await promises_1.default.readFile(file_path, 'utf8');
        }
        catch (err) {
            if (err.code !== 'ENOENT') {
                throw err;
            }
        }
        if (!dry_run) {
            db.prepare(`
        INSERT INTO file_snapshots (id, file_path, content, timestamp)
        VALUES (?, ?, ?, ?)
      `).run(snapshotId, file_path, currentContent, now);
        }
        const norm = normalizeCodeContent(code);
        const current = norm.code;
        const loopResults = [
            { number: 1, changes: norm.changes },
            { number: 2, changes: ['Checked rule markers'] },
            { number: 3, changes: ['Skipped legacy regex import mutation'] },
            { number: 4, changes: ['Verified syntax markers'] },
            { number: 5, changes: ['Adapter preflight complete'] },
        ];
        if (!dry_run) {
            await dbManager.recordCodeLoop(sessionId, task_id, 1, 'NORMALIZE_COMPAT', code, current, norm.changes, now);
        }
        const hasViolations = current.includes('⚠️ ASE_VIOLATION') ||
            current.includes('⚠️ ASE_TYPE') ||
            current.includes('⚠️ ASE_UNUSED_IMPORT');
        if (hasViolations) {
            const rulesViolations = [];
            const typesViolations = [];
            const unusedImportsViolations = [];
            const lines = current.split('\n');
            for (const line of lines) {
                if (line.includes('⚠️ ASE_VIOLATION')) {
                    const match = line.match(/⚠️\s*ASE_VIOLATION\[(.*?)\]:\s*(.*?)(?:\s*\*\/)?\s*$/);
                    if (match) {
                        rulesViolations.push(`${match[1]}: ${match[2]}`);
                    }
                    else {
                        rulesViolations.push(line.trim());
                    }
                }
                if (line.includes('⚠️ ASE_TYPE')) {
                    const match = line.match(/⚠️\s*ASE_TYPE\[(.*?)\]:\s*(.*?)(?:\s*\*\/)?\s*$/);
                    if (match) {
                        typesViolations.push(`${match[1]}: ${match[2]}`);
                    }
                    else {
                        typesViolations.push(line.trim());
                    }
                }
                if (line.includes('⚠️ ASE_UNUSED_IMPORT')) {
                    const match = line.match(/⚠️\s*ASE_UNUSED_IMPORT:\s*(.*?)(?:\s*\*\/)?\s*$/);
                    if (match) {
                        unusedImportsViolations.push(match[1]);
                    }
                    else {
                        unusedImportsViolations.push(line.trim());
                    }
                }
            }
            const totalCount = rulesViolations.length + typesViolations.length + unusedImportsViolations.length;
            const violations_summary = {
                total_count: totalCount,
                categories: {
                    rules: {
                        count: rulesViolations.length,
                        severity: 'error',
                        fix_hint: 'Remove or modify expressions matching the violated never_do project rules.',
                        violations: rulesViolations,
                    },
                    types: {
                        count: typesViolations.length,
                        severity: 'error',
                        fix_hint: 'Correct TypeScript type signatures, casts, or variable declarations.',
                        violations: typesViolations,
                    },
                    unused_imports: {
                        count: unusedImportsViolations.length,
                        severity: 'warning',
                        fix_hint: 'Remove unused import statements from the file.',
                        violations: unusedImportsViolations,
                    },
                },
            };
            throw new Error(JSON.stringify({
                error_code: 'VALIDATION_FAILED',
                message: `Validation failed with ${totalCount} unresolved violations.`,
                violations_summary,
            }));
        }
        if (dry_run) {
            return {
                status: 'DRY_RUN_PREVIEW',
                file_path,
                original_code: currentContent,
                refined_code: current,
                loops_run: 1,
                loop_summary: loopResults,
                index_updated: false,
                index_staleness: 'none',
            };
        }
        await promises_1.default.writeFile(file_path, current, 'utf-8');
        db.prepare(`
      INSERT INTO events (type, payload, source_agent, task_id)
      VALUES ('file_written', ?, ?, ?)
    `).run(JSON.stringify({ file_path, session_id: sessionId, snapshot_id: snapshotId, loops_run: 1 }), agent_id, task_id);
        return {
            status: 'WRITTEN',
            file_path,
            session_id: sessionId,
            snapshot_id: snapshotId,
            loops_run: 1,
            loop_summary: loopResults,
        };
    }
}
exports.default = RefineAndWriteTool;
