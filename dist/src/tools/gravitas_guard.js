"use strict";
Object.defineProperty(exports, "__esModule", { value: true });
const zod_1 = require("zod");
const BaseTool_1 = require("../core/BaseTool");
const gravitas_policy_1 = require("../services/gravitas/gravitas-policy");
const resolve_store_1 = require("../services/gravitas/resolve-store");
const GravitasGuardSchema = zod_1.z.object({
    contract_id: zod_1.z.string().trim().min(1),
    tool: zod_1.z.string().trim().min(1),
    kind: zod_1.z.enum(['read', 'write', 'execute', 'network']),
    mutation: zod_1.z.enum(['none', 'scoped', 'destructive']).optional().default('none'),
    paths: zod_1.z.array(zod_1.z.string().trim().min(1)).optional().default([]),
    command: zod_1.z.string().optional(),
    args: zod_1.z.record(zod_1.z.string(), zod_1.z.unknown()).optional(),
});
class GravitasGuardTool extends BaseTool_1.BaseTool {
    name = 'gravitas_guard';
    description = 'Pre-action GRAVITAS policy guard: enforces read-only mode lock, baseline deny list, write scope, fresh read-before-write SHA-256 verification, destructive shell confirmation, and duplicate-failure blocking.';
    schema = GravitasGuardSchema;
    async execute(args, context) {
        const store = (0, resolve_store_1.resolveGravitasStore)(context);
        const contract = store.getContract(args.contract_id);
        if (!contract) {
            return {
                decision: 'deny',
                reason: `Contract not found: ${args.contract_id}. Create a contract before mutating (fail-closed).`,
                reason_code: 'MISSING_CONTRACT',
            };
        }
        const readFileHashes = store.getReadFileHashes(contract.contract_id);
        const failedFingerprints = store.getActiveFailedFingerprints(contract.contract_id);
        return (0, gravitas_policy_1.evaluateAction)({
            action: {
                tool: args.tool,
                kind: args.kind,
                mutation: args.mutation,
                paths: args.paths,
                command: args.command,
                args: args.args,
            },
            mode: contract.mode,
            allowedWriteScope: contract.allowed_write_scope,
            forbiddenScope: contract.forbidden_scope,
            readFileHashes,
            failedFingerprints,
            repoRoot: contract.repo_root,
        });
    }
}
exports.default = GravitasGuardTool;
