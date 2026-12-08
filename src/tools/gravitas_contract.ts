import { z } from 'zod';
import { BaseTool, ToolContext } from '../core/BaseTool';
import { GRAVITAS_MODES } from '../services/gravitas/gravitas-types';
import { resolveGravitasStore } from '../services/gravitas/resolve-store';

const { getRepoRoot } = require('../utils/ase-home') as { getRepoRoot: (start?: string) => string };

const CriterionSchema = z.object({
  id: z.string().trim().min(1),
  description: z.string().trim().min(1),
  validator_id: z.string().trim().min(1),
});

const ValidatorSchema = z.object({
  id: z.string().trim().min(1),
  command: z.array(z.string().min(1)).min(1),
  description: z.string().optional(),
  timeout_ms: z.number().int().min(500).max(300_000).optional(),
  authority: z.enum(['repo-config', 'user-declared', 'agent-defined']).optional(),
});

const GravitasContractSchema = z.object({
  action: z.enum(['create', 'get', 'list', 'set_mode', 'update_scope']),
  contract_id: z.string().trim().min(1).optional(),
  session_id: z.string().trim().min(1).optional(),
  objective: z.string().trim().min(3).max(4000).optional(),
  mode: z.enum(GRAVITAS_MODES).optional(),
  effort_profile: z.enum(['eco', 'balanced', 'deep']).optional(),
  allowed_write_scope: z.array(z.string().trim().min(1)).optional(),
  forbidden_scope: z.array(z.string().trim().min(1)).optional(),
  acceptance_criteria: z.array(CriterionSchema).optional(),
  required_validators: z.array(z.string().trim().min(1)).optional(),
  validators: z.array(ValidatorSchema).optional(),
  repo_root: z.string().trim().min(1).optional(),
  user_approved: z.boolean().optional().default(false),
  limit: z.number().int().min(1).max(100).optional(),
});

type GravitasContractArgs = z.infer<typeof GravitasContractSchema>;

export default class GravitasContractTool extends BaseTool<GravitasContractArgs> {
  name = 'gravitas_contract';
  description =
    'Manage frozen GRAVITAS task contracts (create, get, list, set_mode, update_scope) with explicit allowed_write_scope, acceptance_criteria, and required_validators.';
  schema = GravitasContractSchema;

  protected async execute(args: GravitasContractArgs, context: ToolContext): Promise<unknown> {
    const store = resolveGravitasStore(context);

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
        const contract = store.updateContractScope(
          args.contract_id,
          args.allowed_write_scope,
          args.forbidden_scope,
          { userApproved: args.user_approved },
        );
        return { success: true, contract };
      }
    }
  }
}
