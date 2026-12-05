import { z } from 'zod';
import { BaseTool, ToolContext } from '../core/BaseTool';
import { decidePlanningPolicy } from '../services/gravitas/gravitas-policy';
import { resolveGravitasStore } from '../services/gravitas/resolve-store';

const GravitasDecideSchema = z.object({
  contract_id: z.string().trim().min(1).optional(),
  signals: z
    .object({
      read_only: z.boolean().optional(),
      trivial: z.boolean().optional(),
      destructive: z.boolean().optional(),
      security: z.boolean().optional(),
      auth: z.boolean().optional(),
      migration: z.boolean().optional(),
      dependent_files: z.boolean().optional(),
      shared_module: z.boolean().optional(),
      broad_fanout: z.boolean().optional(),
      uncertainty: z.enum(['low', 'medium', 'high']).optional(),
      files: z.number().int().min(1).optional(),
      repeated_failures: z.number().int().min(0).optional(),
      assumptions_invalidated: z.boolean().optional(),
      scope_expanded: z.boolean().optional(),
      validator_failure: z.string().optional(),
      localization_uncertain: z.boolean().optional(),
      independent_workstreams: z.number().int().min(1).optional(),
      strict: z.boolean().optional(),
    })
    .default({}),
});

type GravitasDecideArgs = z.infer<typeof GravitasDecideSchema>;

export default class GravitasDecideTool extends BaseTool<GravitasDecideArgs> {
  name = 'gravitas_decide';
  description =
    'Compute and persist a GRAVITAS planning policy decision record (direct | compact | deep | replan) with reason_codes from task risk signals.';
  schema = GravitasDecideSchema;

  protected async execute(args: GravitasDecideArgs, context: ToolContext): Promise<unknown> {
    const store = resolveGravitasStore(context);
    let mode: string | undefined;
    if (args.contract_id) {
      const contract = store.getContract(args.contract_id);
      if (!contract) {
        return { success: false, error: `Contract not found: ${args.contract_id}` };
      }
      mode = contract.mode;
    }

    const decision = decidePlanningPolicy(args.signals, mode);
    store.recordPolicyDecision(args.signals, decision, args.contract_id);

    return {
      success: true,
      contract_id: args.contract_id ?? null,
      decision,
    };
  }
}
