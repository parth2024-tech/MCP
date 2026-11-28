import path from 'path';
import { z } from 'zod';
import { getRagRuntimeConfig } from '../config/rag-config';
import { BaseTool, ToolContext } from '../core/BaseTool';
import { buildAbstentionResponse, verifyGroundedAnswer } from '../services/rag/answer-verifier';
import { ContextPacker, type PackedContextBundle } from '../services/rag/context-packer';
import {
  HybridRetriever,
  NoopReranker,
  type FallbackRetrieveResult,
} from '../services/rag/hybrid-retriever';
import { createPinnedEmbeddingProvider } from '../services/rag/pinned-embedder-adapter';
import { RagStore } from '../services/rag/rag-store';
import { BraveFetchProvider, FirecrawlProvider } from '../services/rag/web-providers';
import type { EmbeddingProvider, TrustTier, WebFetcherProvider } from '../types/rag-providers';

const { getRepoRoot } = require('../utils/ase-home') as { getRepoRoot: (start?: string) => string };
const { logger } = require('../utils/logger') as {
  logger: {
    info: (tag: string, msg: string, details?: Record<string, unknown>) => void;
    warn: (tag: string, msg: string, details?: Record<string, unknown>) => void;
    error: (tag: string, msg: string, details?: Record<string, unknown>) => void;
  };
};

const RagQuerySchema = z.object({
  query: z
    .string()
    .trim()
    .min(1)
    .max(2000)
    .describe('Question or search query for the Confidence-Gated Hybrid RAG pipeline'),
  top_k: z
    .number()
    .int()
    .min(1)
    .max(20)
    .optional()
    .default(8)
    .describe('Maximum parent sections to retrieve prior to budget packing'),
  max_tokens: z
    .number()
    .int()
    .min(200)
    .max(8000)
    .optional()
    .describe('Strict output token budget for packed evidence (default: 2400)'),
  allow_web_fallback: z
    .boolean()
    .optional()
    .describe('Allow confidence-gated Tier 3 web fallback when local evidence is stale or missing'),
  tiers: z
    .array(z.union([z.literal(1), z.literal(2), z.literal(3)]))
    .min(1)
    .max(3)
    .optional()
    .describe('Optional trust tiers filter ([1, 2, 3])'),
  db_path: z
    .string()
    .trim()
    .min(1)
    .max(500)
    .optional()
    .describe('Optional workspace-relative path to the SQLite RAG index'),
  draft_answer: z
    .string()
    .trim()
    .min(1)
    .max(16000)
    .optional()
    .describe('Optional draft answer to validate deterministically against packed citations and abstention rules'),
});

type RagQueryArgs = z.infer<typeof RagQuerySchema>;

function resolveContainedDbPath(repoRoot: string, requestedPath?: string): string {
  const cfg = getRagRuntimeConfig();
  if (!requestedPath) return cfg.defaultDbPath;

  const resolved = path.isAbsolute(requestedPath)
    ? path.resolve(requestedPath)
    : path.resolve(repoRoot, requestedPath);
  const rel = path.relative(repoRoot, resolved);
  if (rel.startsWith('..') || path.isAbsolute(rel)) {
    throw new Error(`Security rejection: db_path "${requestedPath}" escapes repository root`);
  }
  return resolved;
}

export default class RagQueryTool extends BaseTool<RagQueryArgs> {
  name = 'rag_query';
  description =
    'Executes Confidence-Gated Hybrid RAG (Dense + BM25 + 1-hop graph + optional Tier 3 web fallback + authority-aware context packing and citation grounding contracts).';
  schema = RagQuerySchema;

  private readonly storePool = new Map<string, RagStore>();
  private embedderPromise: Promise<EmbeddingProvider> | null = null;
  private readonly defaultPacker = new ContextPacker();

  private resolveFromContainer<T>(context: ToolContext, key: string): T | null {
    if (context.container && context.container.has(key)) {
      return context.container.resolve<T>(key);
    }
    return null;
  }

  private async getEmbedder(context: ToolContext): Promise<EmbeddingProvider> {
    const injected = this.resolveFromContainer<EmbeddingProvider>(context, 'RagEmbedder');
    if (injected) return injected;
    if (!this.embedderPromise) {
      this.embedderPromise = createPinnedEmbeddingProvider();
    }
    return this.embedderPromise;
  }

  private getStore(context: ToolContext, dbPath: string, registerDefault: boolean): RagStore {
    const injected = this.resolveFromContainer<RagStore>(context, 'RagStore');
    if (injected) return injected;

    let store = this.storePool.get(dbPath);
    if (!store) {
      store = new RagStore(dbPath);
      this.storePool.set(dbPath, store);
      if (registerDefault && context.container && !context.container.has('RagStore')) {
        context.container.register('RagStore', store);
      }
    }
    return store;
  }

  private getWebFetcher(
    context: ToolContext,
    store: RagStore,
    allowFallback: boolean
  ): WebFetcherProvider | undefined {
    if (!allowFallback) return undefined;
    const injected = this.resolveFromContainer<WebFetcherProvider>(context, 'WebFetcherProvider');
    if (injected) return injected;

    const cfg = getRagRuntimeConfig();
    if (cfg.braveApiKey) {
      return new BraveFetchProvider({ store, apiKey: cfg.braveApiKey });
    }
    if (cfg.firecrawlApiKey) {
      return new FirecrawlProvider({ store, apiKey: cfg.firecrawlApiKey });
    }
    return undefined;
  }

  protected async execute(args: RagQueryArgs, context: ToolContext): Promise<Record<string, unknown>> {
    const totalStart = performance.now();
    const cfg = getRagRuntimeConfig();
    const repoRoot = getRepoRoot();
    const dbPath = resolveContainedDbPath(repoRoot, args.db_path);
    const maxTokens = args.max_tokens ?? cfg.defaultMaxTokens;
    const allowWebFallback = args.allow_web_fallback ?? cfg.allowWebFallbackByDefault;

    const store = this.getStore(context, dbPath, !args.db_path);
    const injectedRetriever = this.resolveFromContainer<HybridRetriever>(context, 'HybridRetriever');

    const activeRetriever =
      injectedRetriever ??
      (await (async () => {
        const embedder = await this.getEmbedder(context);
        store.verifyOrInitModelMeta(embedder.pin);
        const webFetcher = this.getWebFetcher(context, store, allowWebFallback);
        return new HybridRetriever(store, embedder, new NoopReranker(), {}, webFetcher);
      })());

    const tiersFilter = args.tiers as readonly TrustTier[] | undefined;
    const retrieval: FallbackRetrieveResult = allowWebFallback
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

    const packer = this.resolveFromContainer<ContextPacker>(context, 'ContextPacker') ?? this.defaultPacker;
    const bundle: PackedContextBundle = packer.packFromStore(
      store,
      args.query,
      retrieval.gate,
      retrieval.results,
      { maxTotalTokens: maxTokens }
    );

    const abstentionResponse =
      bundle.gate.decision === 'ABSTAIN' || bundle.evidence.length === 0
        ? buildAbstentionResponse(bundle.gate)
        : null;

    const verificationReport = args.draft_answer
      ? verifyGroundedAnswer({ bundle, draftAnswer: args.draft_answer })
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
