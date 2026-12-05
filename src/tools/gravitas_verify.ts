import { execFile } from 'child_process';
import { promisify } from 'util';
import { z } from 'zod';
import { BaseTool, ToolContext } from '../core/BaseTool';
import { resolveGravitasStore } from '../services/gravitas/resolve-store';

const execFileAsync = promisify(execFile);

const GravitasVerifySchema = z.object({
  action: z.enum(['run_validator', 'completion_gate']),
  contract_id: z.string().trim().min(1),
  validator_id: z.string().trim().min(1).optional(),
  command: z.array(z.string().min(1)).min(1).optional(),
  timeout_ms: z.number().int().min(500).max(300_000).optional().default(60_000),
});

type GravitasVerifyArgs = z.infer<typeof GravitasVerifySchema>;

export default class GravitasVerifyTool extends BaseTool<GravitasVerifyArgs> {
  name = 'gravitas_verify';
  description =
    'Execute declared GRAVITAS validators (recording hash-linked PASS/FAIL evidence) or evaluate the Completion Gate (VERDICT: PASS / FAIL).';
  schema = GravitasVerifySchema;

  protected async execute(args: GravitasVerifyArgs, context: ToolContext): Promise<unknown> {
    const store = resolveGravitasStore(context);
    const contract = store.getContract(args.contract_id);
    if (!contract) {
      return { success: false, error: `Contract not found: ${args.contract_id}` };
    }

    if (args.action === 'completion_gate') {
      const receipt = store.evaluateCompletionGate(contract.contract_id);
      return { success: receipt.verdict === 'PASS', receipt };
    }

    if (!args.validator_id) {
      throw new Error('validator_id is required when action=run_validator');
    }

    const declared = contract.validators.find((v) => v.id === args.validator_id);
    const cmd = args.command ?? declared?.command;
    if (!cmd || cmd.length === 0) {
      throw new Error(`No command provided or declared for validator_id=${args.validator_id}`);
    }

    const timeout = declared?.timeout_ms ?? args.timeout_ms;
    const [bin, ...cmdArgs] = cmd;
    let exitCode = 0;
    let output = '';

    try {
      const res = await execFileAsync(bin, cmdArgs, {
        cwd: contract.repo_root,
        timeout,
        maxBuffer: 1024 * 1024,
      });
      output = `${res.stdout ?? ''}${res.stderr ?? ''}`.trim();
    } catch (err: unknown) {
      const e = err as { code?: number | string; stdout?: string; stderr?: string; message?: string };
      exitCode = typeof e.code === 'number' ? e.code : 1;
      output = `${e.stdout ?? ''}\n${e.stderr ?? ''}\n${e.message ?? ''}`.trim();
    }

    const verdict = exitCode === 0 ? 'PASS' : 'FAIL';
    const entry = store.appendEvidence({
      contract_id: contract.contract_id,
      kind: 'validator',
      validator_id: args.validator_id,
      command: cmd,
      exit_code: exitCode,
      verdict,
      output_excerpt: output.slice(0, 4000),
    });

    return {
      success: verdict === 'PASS',
      verdict,
      formatted_verdict:
        verdict === 'PASS' ? 'VERDICT: PASS' : `VERDICT: FAIL -- validator ${args.validator_id} exited ${exitCode}`,
      entry,
    };
  }
}
