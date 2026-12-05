import { execFile } from 'child_process';
import { promisify } from 'util';
import { z } from 'zod';
import { BaseTool, ToolContext } from '../core/BaseTool';
import { loadRepoGravitasConfig } from '../services/gravitas/gravitas-store';
import type { ValidatorAuthority } from '../services/gravitas/gravitas-types';
import { resolveGravitasStore } from '../services/gravitas/resolve-store';
import { computeWorkspaceFingerprint } from '../services/gravitas/workspace-fingerprint';

const execFileAsync = promisify(execFile);
const MAX_OUTPUT_CHARS = 4000;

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
    'Execute declared GRAVITAS validators (recording workspace-fingerprinted PASS/FAIL evidence) or evaluate the Completion Gate (VERDICT: PASS / FAIL).';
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

    const repoCfg = loadRepoGravitasConfig(contract.repo_root);
    const repoValidator = (repoCfg.validators ?? []).find((v) => v.id === args.validator_id);
    const declared = contract.validators.find((v) => v.id === args.validator_id);

    let cmd: readonly string[] | undefined;
    let authority: ValidatorAuthority = 'agent-defined';

    if (args.command && args.command.length > 0) {
      cmd = args.command;
      if (
        repoValidator &&
        JSON.stringify(repoValidator.command) === JSON.stringify(args.command)
      ) {
        authority = 'repo-config';
      } else {
        authority = 'agent-defined';
      }
    } else if (repoValidator) {
      cmd = repoValidator.command;
      authority = 'repo-config';
    } else if (declared) {
      cmd = declared.command;
      authority = declared.authority ?? 'agent-defined';
    }

    if (!cmd || cmd.length === 0) {
      throw new Error(`No command provided or declared for validator_id=${args.validator_id}`);
    }

    const timeout = repoValidator?.timeout_ms ?? declared?.timeout_ms ?? args.timeout_ms;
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
      const e = err as {
        code?: number | string;
        killed?: boolean;
        signal?: string;
        stdout?: string;
        stderr?: string;
        message?: string;
      };
      exitCode = typeof e.code === 'number' ? e.code : 1;
      const timeoutNote = e.killed ? `[TIMEOUT after ${timeout}ms]\n` : '';
      output = `${timeoutNote}${e.stdout ?? ''}\n${e.stderr ?? ''}\n${e.message ?? ''}`.trim();
    }

    const verdict = exitCode === 0 ? 'PASS' : 'FAIL';
    const workspaceFp = computeWorkspaceFingerprint(
      contract.repo_root,
      contract.allowed_write_scope,
    );
    const entry = store.appendEvidence({
      contract_id: contract.contract_id,
      kind: 'validator',
      validator_id: args.validator_id,
      validator_authority: authority,
      command: cmd,
      exit_code: exitCode,
      verdict,
      workspace_fingerprint: workspaceFp,
      output_excerpt: output.slice(0, MAX_OUTPUT_CHARS),
    });

    return {
      success: verdict === 'PASS',
      verdict,
      authority,
      formatted_verdict:
        verdict === 'PASS'
          ? `VERDICT: PASS (${authority})`
          : `VERDICT: FAIL (${authority}) -- validator ${args.validator_id} exited ${exitCode}`,
      entry,
    };
  }
}
