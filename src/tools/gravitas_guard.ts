import { z } from 'zod';
import { BaseTool, ToolContext } from '../core/BaseTool';
import { evaluateAction } from '../services/gravitas/gravitas-policy';
import { resolveGravitasStore } from '../services/gravitas/resolve-store';

const GravitasGuardSchema = z.object({
  contract_id: z.string().trim().min(1),
  tool: z.string().trim().min(1),
  kind: z.enum(['read', 'write', 'execute', 'network']),
  mutation: z.enum(['none', 'scoped', 'destructive']).optional().default('none'),
  paths: z.array(z.string().trim().min(1)).optional().default([]),
  command: z.string().optional(),
  args: z.record(z.string(), z.unknown()).optional(),
});

type GravitasGuardArgs = z.infer<typeof GravitasGuardSchema>;

export default class GravitasGuardTool extends BaseTool<GravitasGuardArgs> {
  name = 'gravitas_guard';
  description =
    'Pre-action GRAVITAS policy guard: enforces read-only mode lock, baseline deny list, write scope, fresh read-before-write SHA-256 verification, destructive shell confirmation, and duplicate-failure blocking.';
  schema = GravitasGuardSchema;

  protected async execute(args: GravitasGuardArgs, context: ToolContext): Promise<unknown> {
    const store = resolveGravitasStore(context);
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

    return evaluateAction({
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
