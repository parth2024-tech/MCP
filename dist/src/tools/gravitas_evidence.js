"use strict";
Object.defineProperty(exports, "__esModule", { value: true });
const zod_1 = require("zod");
const BaseTool_1 = require("../core/BaseTool");
const gravitas_policy_1 = require("../services/gravitas/gravitas-policy");
const resolve_store_1 = require("../services/gravitas/resolve-store");
const GravitasEvidenceSchema = zod_1.z.object({
    action: zod_1.z.enum(['record_read', 'record_mutation', 'record_failure', 'resolve_failure', 'list', 'verify_chain']),
    contract_id: zod_1.z.string().trim().min(1),
    paths: zod_1.z.array(zod_1.z.string().trim().min(1)).optional().default([]),
    fingerprint: zod_1.z.string().trim().min(1).optional(),
    output_excerpt: zod_1.z.string().optional(),
    resolution_note: zod_1.z.string().trim().min(1).optional(),
});
class GravitasEvidenceTool extends BaseTool_1.BaseTool {
    name = 'gravitas_evidence';
    description = 'Append to or inspect the GRAVITAS hash-linked evidence ledger (server-hashed record_read, optional record_mutation hint, record_failure, resolve_failure, list, verify_chain).';
    schema = GravitasEvidenceSchema;
    async execute(args, context) {
        const store = (0, resolve_store_1.resolveGravitasStore)(context);
        const contract = store.getContract(args.contract_id);
        if (!contract) {
            return { success: false, error: `Contract not found: ${args.contract_id}` };
        }
        switch (args.action) {
            case 'record_read': {
                if (args.paths.length === 0) {
                    throw new Error('paths is required for record_read');
                }
                const entries = [];
                for (const p of args.paths) {
                    const resolved = (0, gravitas_policy_1.canonicalizePath)(p, contract.repo_root);
                    const fileSha = (0, gravitas_policy_1.computeFileSha256)(resolved);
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
                const resolvedFirst = (0, gravitas_policy_1.canonicalizePath)(args.paths[0], contract.repo_root);
                const fileSha = (0, gravitas_policy_1.computeFileSha256)(resolvedFirst);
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
exports.default = GravitasEvidenceTool;
