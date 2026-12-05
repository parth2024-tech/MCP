import { z } from 'zod';
import { BaseTool, ToolContext } from '../core/BaseTool';
import { canonicalizePath, computeFileSha256 } from '../services/gravitas/gravitas-policy';
import type { EvidenceEntry } from '../services/gravitas/gravitas-types';
import { resolveGravitasStore } from '../services/gravitas/resolve-store';

const GravitasEvidenceSchema = z.object({
  action: z.enum(['record_read', 'record_mutation', 'record_failure', 'resolve_failure', 'list', 'verify_chain']),
  contract_id: z.string().trim().min(1),
  paths: z.array(z.string().trim().min(1)).optional().default([]),
  fingerprint: z.string().trim().min(1).optional(),
  output_excerpt: z.string().optional(),
  resolution_note: z.string().trim().min(1).optional(),
});

type GravitasEvidenceArgs = z.infer<typeof GravitasEvidenceSchema>;

export default class GravitasEvidenceTool extends BaseTool<GravitasEvidenceArgs> {
  name = 'gravitas_evidence';
  description =
    'Append to or inspect the GRAVITAS hash-linked evidence ledger (server-hashed record_read, optional record_mutation hint, record_failure, resolve_failure, list, verify_chain).';
  schema = GravitasEvidenceSchema;

  protected async execute(args: GravitasEvidenceArgs, context: ToolContext): Promise<unknown> {
    const store = resolveGravitasStore(context);
    const contract = store.getContract(args.contract_id);
    if (!contract) {
      return { success: false, error: `Contract not found: ${args.contract_id}` };
    }

    switch (args.action) {
      case 'record_read': {
        if (args.paths.length === 0) {
          throw new Error('paths is required for record_read');
        }
        const entries: EvidenceEntry[] = [];
        for (const p of args.paths) {
          const resolved = canonicalizePath(p, contract.repo_root);
          const fileSha = computeFileSha256(resolved);
          const entry = store.appendEvidence({
            contract_id: contract.contract_id,
            kind: 'read',
            target_paths: [p],
            file_sha256: fileSha,
          });
          entries.push(entry);
        }
        return { success: true, entry: entries[entries.length - 1], entries };
      }
      case 'record_mutation': {
        if (args.paths.length === 0) {
          throw new Error('paths is required for record_mutation');
        }
        const resolvedFirst = canonicalizePath(args.paths[0], contract.repo_root);
        const fileSha = computeFileSha256(resolvedFirst);
        const entry = store.appendEvidence({
          contract_id: contract.contract_id,
          kind: 'mutation',
          target_paths: args.paths,
          file_sha256: fileSha,
        });
        return { success: true, entry };
      }
      case 'record_failure': {
        if (!args.fingerprint) {
          throw new Error('fingerprint is required for record_failure');
        }
        const entry = store.appendEvidence({
          contract_id: contract.contract_id,
          kind: 'failure',
          target_paths: args.paths,
          fingerprint: args.fingerprint,
          output_excerpt: args.output_excerpt ?? null,
          verdict: 'FAIL',
        });
        return { success: true, entry };
      }
      case 'resolve_failure': {
        if (!args.fingerprint || !args.resolution_note) {
          throw new Error('fingerprint and resolution_note are required for resolve_failure');
        }
        const entry = store.appendEvidence({
          contract_id: contract.contract_id,
          kind: 'failure_resolution',
          fingerprint: args.fingerprint,
          resolution_note: args.resolution_note,
        });
        return { success: true, entry };
      }
      case 'list': {
        return { success: true, entries: store.listEvidence(contract.contract_id) };
      }
      case 'verify_chain': {
        return { success: true, ...store.verifyChain(contract.contract_id) };
      }
    }
  }
}
