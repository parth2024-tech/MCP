"use strict";
Object.defineProperty(exports, "__esModule", { value: true });
const zod_1 = require("zod");
const BaseTool_1 = require("../core/BaseTool");
const gravitas_policy_1 = require("../services/gravitas/gravitas-policy");
const resolve_store_1 = require("../services/gravitas/resolve-store");
const GravitasDecideSchema = zod_1.z.object({
    contract_id: zod_1.z.string().trim().min(1).optional(),
    signals: zod_1.z
        .object({
        read_only: zod_1.z.boolean().optional(),
        trivial: zod_1.z.boolean().optional(),
        destructive: zod_1.z.boolean().optional(),
        security: zod_1.z.boolean().optional(),
        auth: zod_1.z.boolean().optional(),
        migration: zod_1.z.boolean().optional(),
        dependent_files: zod_1.z.boolean().optional(),
        shared_module: zod_1.z.boolean().optional(),
        broad_fanout: zod_1.z.boolean().optional(),
        uncertainty: zod_1.z.enum(['low', 'medium', 'high']).optional(),
        files: zod_1.z.number().int().min(1).optional(),
        repeated_failures: zod_1.z.number().int().min(0).optional(),
        assumptions_invalidated: zod_1.z.boolean().optional(),
        scope_expanded: zod_1.z.boolean().optional(),
        validator_failure: zod_1.z.string().optional(),
        localization_uncertain: zod_1.z.boolean().optional(),
        independent_workstreams: zod_1.z.number().int().min(1).optional(),
        strict: zod_1.z.boolean().optional(),
    })
        .default({}),
});
class GravitasDecideTool extends BaseTool_1.BaseTool {
    name = 'gravitas_decide';
    description = 'Compute and persist a GRAVITAS planning policy decision record (direct | compact | deep | replan) with reason_codes from task risk signals.';
    schema = GravitasDecideSchema;
    async execute(args, context) {
        const store = (0, resolve_store_1.resolveGravitasStore)(context);
        let mode;
        if (args.contract_id) {
            const contract = store.getContract(args.contract_id);
            if (!contract) {
                return { success: false, error: `Contract not found: ${args.contract_id}` };
            }
            mode = contract.mode;
        }
        const decision = (0, gravitas_policy_1.decidePlanningPolicy)(args.signals, mode);
        store.recordPolicyDecision(args.signals, decision, args.contract_id);
        return {
            success: true,
            contract_id: args.contract_id ?? null,
            decision,
        };
    }
}
exports.default = GravitasDecideTool;
