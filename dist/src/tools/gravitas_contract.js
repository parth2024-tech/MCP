"use strict";
Object.defineProperty(exports, "__esModule", { value: true });
const zod_1 = require("zod");
const BaseTool_1 = require("../core/BaseTool");
const gravitas_types_1 = require("../services/gravitas/gravitas-types");
const resolve_store_1 = require("../services/gravitas/resolve-store");
const { getRepoRoot } = require('../utils/ase-home');
const CriterionSchema = zod_1.z.object({
    id: zod_1.z.string().trim().min(1),
    description: zod_1.z.string().trim().min(1),
    validator_id: zod_1.z.string().trim().min(1),
});
const ValidatorSchema = zod_1.z.object({
    id: zod_1.z.string().trim().min(1),
    command: zod_1.z.array(zod_1.z.string().min(1)).min(1),
    description: zod_1.z.string().optional(),
    timeout_ms: zod_1.z.number().int().min(500).max(300_000).optional(),
    authority: zod_1.z.enum(['repo-config', 'user-declared', 'agent-defined']).optional(),
});
const GravitasContractSchema = zod_1.z.object({
    action: zod_1.z.enum(['create', 'get', 'list', 'set_mode', 'update_scope']),
    contract_id: zod_1.z.string().trim().min(1).optional(),
    session_id: zod_1.z.string().trim().min(1).optional(),
    objective: zod_1.z.string().trim().min(3).max(4000).optional(),
    mode: zod_1.z.enum(gravitas_types_1.GRAVITAS_MODES).optional(),
    effort_profile: zod_1.z.enum(['eco', 'balanced', 'deep']).optional(),
    allowed_write_scope: zod_1.z.array(zod_1.z.string().trim().min(1)).optional(),
    forbidden_scope: zod_1.z.array(zod_1.z.string().trim().min(1)).optional(),
    acceptance_criteria: zod_1.z.array(CriterionSchema).optional(),
    required_validators: zod_1.z.array(zod_1.z.string().trim().min(1)).optional(),
    validators: zod_1.z.array(ValidatorSchema).optional(),
    repo_root: zod_1.z.string().trim().min(1).optional(),
    user_approved: zod_1.z.boolean().optional().default(false),
    limit: zod_1.z.number().int().min(1).max(100).optional(),
});
class GravitasContractTool extends BaseTool_1.BaseTool {
    name = 'gravitas_contract';
    description = 'Manage frozen GRAVITAS task contracts (create, get, list, set_mode, update_scope) with explicit allowed_write_scope, acceptance_criteria, and required_validators.';
    schema = GravitasContractSchema;
    async execute(args, context) {
        const store = (0, resolve_store_1.resolveGravitasStore)(context);
        switch (args.action) {
            case 'create': {
                if (!args.objective) {
                    throw new Error('objective is required when action=create');
                }
                const contract = store.createContract({
                    contract_id: args.contract_id,
                    session_id: args.session_id,
                    objective: args.objective,
                    mode: args.mode,
                    effort_profile: args.effort_profile,
                    allowed_write_scope: args.allowed_write_scope,
                    forbidden_scope: args.forbidden_scope,
                    acceptance_criteria: args.acceptance_criteria,
                    required_validators: args.required_validators,
                    validators: args.validators,
                    repo_root: args.repo_root || getRepoRoot(),
                });
                return { success: true, contract };
            }
            case 'get': {
                if (!args.contract_id) {
                    throw new Error('contract_id is required when action=get');
                }
                const contract = store.getContract(args.contract_id);
                if (!contract) {
                    return { success: false, error: `Contract not found: ${args.contract_id}` };
                }
                return { success: true, contract };
            }
            case 'list': {
                return { success: true, contracts: store.listContracts(args.limit ?? 20) };
            }
            case 'set_mode': {
                if (!args.contract_id || !args.mode) {
                    throw new Error('contract_id and mode are required when action=set_mode');
                }
                const contract = store.updateContractMode(args.contract_id, args.mode, {
                    userApproved: args.user_approved,
                });
                return { success: true, contract };
            }
            case 'update_scope': {
                if (!args.contract_id || !args.allowed_write_scope) {
                    throw new Error('contract_id and allowed_write_scope are required when action=update_scope');
                }
                const contract = store.updateContractScope(args.contract_id, args.allowed_write_scope, args.forbidden_scope, { userApproved: args.user_approved });
                return { success: true, contract };
            }
        }
    }
}
exports.default = GravitasContractTool;
