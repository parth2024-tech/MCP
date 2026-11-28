"use strict";
var __importDefault = (this && this.__importDefault) || function (mod) {
    return (mod && mod.__esModule) ? mod : { "default": mod };
};
Object.defineProperty(exports, "__esModule", { value: true });
const path_1 = __importDefault(require("path"));
const zod_1 = require("zod");
const rag_config_1 = require("../config/rag-config");
const BaseTool_1 = require("../core/BaseTool");
const answer_verifier_1 = require("../services/rag/answer-verifier");
const context_packer_1 = require("../services/rag/context-packer");
const hybrid_retriever_1 = require("../services/rag/hybrid-retriever");
const pinned_embedder_adapter_1 = require("../services/rag/pinned-embedder-adapter");
const rag_store_1 = require("../services/rag/rag-store");
const web_providers_1 = require("../services/rag/web-providers");
const { getRepoRoot } = require('../utils/ase-home');
const { logger } = require('../utils/logger');
const RagQuerySchema = zod_1.z.object({
    query: zod_1.z
        .string()
        .trim()
        .min(1)
        .max(2000)
        .describe('Question or search query for the Confidence-Gated Hybrid RAG pipeline'),
    top_k: zod_1.z
        .number()
        .int()
        .min(1)
        .max(20)
        .optional()
        .default(8)
        .describe('Maximum parent sections to retrieve prior to budget packing'),
    max_tokens: zod_1.z
        .number()
        .int()
        .min(200)
        .max(8000)
        .optional()
        .describe('Strict output token budget for packed evidence (default: 2400)'),
    allow_web_fallback: zod_1.z
        .boolean()
        .optional()
        .describe('Allow confidence-gated Tier 3 web fallback when local evidence is stale or missing'),
    tiers: zod_1.z
        .array(zod_1.z.union([zod_1.z.literal(1), zod_1.z.literal(2), zod_1.z.literal(3)]))
        .min(1)
        .max(3)
        .optional()
        .describe('Optional trust tiers filter ([1, 2, 3])'),
    db_path: zod_1.z
        .string()
        .trim()
        .min(1)
        .max(500)
        .optional()
        .describe('Optional workspace-relative path to the SQLite RAG index'),
    draft_answer: zod_1.z
        .string()
        .trim()
        .min(1)
        .max(16000)
        .optional()
        .describe('Optional draft answer to validate deterministically against packed citations and abstention rules'),
});
function resolveContainedDbPath(repoRoot, requestedPath) {
    const cfg = (0, rag_config_1.getRagRuntimeConfig)();
    if (!requestedPath)
        return cfg.defaultDbPath;
    const resolved = path_1.default.isAbsolute(requestedPath)
        ? path_1.default.resolve(requestedPath)
        : path_1.default.resolve(repoRoot, requestedPath);
    const rel = path_1.default.relative(repoRoot, resolved);
    if (rel.startsWith('..') || path_1.default.isAbsolute(rel)) {
        throw new Error(`Security rejection: db_path "${requestedPath}" escapes repository root`);
    }
    return resolved;
}
class RagQueryTool extends BaseTool_1.BaseTool {
    name = 'rag_query';
    description = 'Executes Confidence-Gated Hybrid RAG (Dense + BM25 + 1-hop graph + optional Tier 3 web fallback + authority-aware context packing and citation grounding contracts).';
    schema = RagQuerySchema;
    storePool = new Map();
    embedderPromise = null;
    defaultPacker = new context_packer_1.ContextPacker();
    resolveFromContainer(context, key) {
        if (context.container && context.container.has(key)) {
            return context.container.resolve(key);
        }
        return null;
    }
    async getEmbedder(context) {
        const injected = this.resolveFromContainer(context, 'RagEmbedder');
        if (injected)
            return injected;
        if (!this.embedderPromise) {
            this.embedderPromise = (0, pinned_embedder_adapter_1.createPinnedEmbeddingProvider)();
        }
        return this.embedderPromise;
    }
    getStore(context, dbPath, registerDefault) {
        const injected = this.resolveFromContainer(context, 'RagStore');
        if (injected)
            return injected;
        let store = this.storePool.get(dbPath);
        if (!store) {
            store = new rag_store_1.RagStore(dbPath);
            this.storePool.set(dbPath, store);
            if (registerDefault && context.container && !context.container.has('RagStore')) {
                context.container.register('RagStore', store);
            }
        }
        return store;
    }
    getWebFetcher(context, store, allowFallback) {
        if (!allowFallback)
            return undefined;
        const injected = this.resolveFromContainer(context, 'WebFetcherProvider');
        if (injected)
            return injected;
        const cfg = (0, rag_config_1.getRagRuntimeConfig)();
        if (cfg.braveApiKey) {
            return new web_providers_1.BraveFetchProvider({ store, apiKey: cfg.braveApiKey });
        }
        if (cfg.firecrawlApiKey) {
            return new web_providers_1.FirecrawlProvider({ store, apiKey: cfg.firecrawlApiKey });
        }
        return undefined;
    }
    async execute(args, context) {
        const totalStart = performance.now();
        const cfg = (0, rag_config_1.getRagRuntimeConfig)();
        const repoRoot = getRepoRoot();
        const dbPath = resolveContainedDbPath(repoRoot, args.db_path);
        const maxTokens = args.max_tokens ?? cfg.defaultMaxTokens;
        const allowWebFallback = args.allow_web_fallback ?? cfg.allowWebFallbackByDefault;
        const store = this.getStore(context, dbPath, !args.db_path);
        const injectedRetriever = this.resolveFromContainer(context, 'HybridRetriever');
        const activeRetriever = injectedRetriever ??
            (await (async () => {
                const embedder = await this.getEmbedder(context);
                store.verifyOrInitModelMeta(embedder.pin);
                const webFetcher = this.getWebFetcher(context, store, allowWebFallback);
                return new hybrid_retriever_1.HybridRetriever(store, embedder, new hybrid_retriever_1.NoopReranker(), {}, webFetcher);
            })());
        const tiersFilter = args.tiers;
        const retrieval = allowWebFallback
            ? await activeRetriever.retrieveWithFallback(args.query, {
                tiers: tiersFilter,
                topK: args.top_k,
                maxSearchResults: cfg.maxSearchResults,
                maxFetchPages: cfg.maxFetchPages,
                signal: context.signal,
            })
            : {
                ...(await activeRetriever.retrieve(args.query, {
                    tiers: tiersFilter,
                    topK: args.top_k,
                })),
                fallbackTriggered: false,
                fetchedUrls: [],
                ingestedCount: 0,
                fallbackErrors: [],
            };
        const packer = this.resolveFromContainer(context, 'ContextPacker') ?? this.defaultPacker;
        const bundle = packer.packFromStore(store, args.query, retrieval.gate, retrieval.results, { maxTotalTokens: maxTokens });
        const abstentionResponse = bundle.gate.decision === 'ABSTAIN' || bundle.evidence.length === 0
            ? (0, answer_verifier_1.buildAbstentionResponse)(bundle.gate)
            : null;
        const verificationReport = args.draft_answer
            ? (0, answer_verifier_1.verifyGroundedAnswer)({ bundle, draftAnswer: args.draft_answer })
            : null;
        const totalLatencyMs = Number((performance.now() - totalStart).toFixed(3));
        logger.info('RagQueryTool', 'Executed Confidence-Gated Hybrid RAG query', {
            reqId: context.reqId,
            decision: bundle.gate.decision,
            reason: bundle.gate.reason,
            evidenceCount: bundle.evidence.length,
            conflicts: bundle.conflicts.length,
            packLatencyMs: bundle.packLatencyMs,
            totalLatencyMs,
        });
        return {
            gateDecision: {
                decision: bundle.gate.decision,
                reason: bundle.gate.reason,
                topConfidence: Number(bundle.gate.topConfidence.toFixed(4)),
                entityCoverage: Number(bundle.gate.entityCoverage.toFixed(4)),
                requiresFreshness: bundle.gate.requiresFreshness,
            },
            evidence: bundle.evidence.map((e) => ({
                citationId: e.citationId,
                parentId: e.parentId,
                docId: e.docId,
                tier: e.tier,
                sourceKind: e.sourceKind,
                authorityRank: e.authorityRank,
                effectivePrecedence: e.effectivePrecedence,
                canonicalUri: e.canonicalUri,
                headingPath: e.headingPath,
                startLine: e.startLine,
                endLine: e.endLine,
                relevanceScore: e.relevanceScore,
                tokenCount: e.tokenCount,
                truncated: e.truncated,
                untrustedQuarantined: e.untrustedQuarantined,
                contradictedByCitationId: e.contradictedByCitationId,
                supersededBy: e.supersededBy,
                provenance: e.provenance,
                content: e.rawContent,
                wrappedContent: e.wrappedContent,
            })),
            conflicts: bundle.conflicts,
            supersededNotices: bundle.supersededNotices,
            missingEntities: bundle.gate.missingInternalEntities,
            synthesisPromptContract: bundle.synthesisPromptContract,
            formattedContext: bundle.formattedContext,
            abstentionResponse,
            verificationReport,
            telemetry: {
                retrievalLatencyMs: retrieval.latencyMs,
                packLatencyMs: bundle.packLatencyMs,
                totalLatencyMs,
                candidatesEvaluated: retrieval.candidatesEvaluated,
                graphInjectedCount: retrieval.graphInjectedCount,
                fallbackTriggered: retrieval.fallbackTriggered,
                fetchedUrls: retrieval.fetchedUrls,
                ingestedCount: retrieval.ingestedCount,
                fallbackErrors: retrieval.fallbackErrors,
                totalPackedTokens: bundle.totalTokens,
                maxTotalTokens: bundle.maxTotalTokens,
                budgetRemaining: bundle.budgetRemaining,
                droppedParentIds: bundle.droppedParentIds,
            },
        };
    }
}
exports.default = RagQueryTool;
