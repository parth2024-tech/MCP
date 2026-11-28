import type {
  SanitizedWebPage,
  SpendGuardPolicy,
  WebFetcherProvider,
  WebSearchHit,
} from '../../types/rag-providers';
import { RagStore } from './rag-store';
import {
  DEFAULT_MAX_BYTES,
  DEFAULT_TOTAL_TIMEOUT_MS,
  ssrfSafeFetch,
  type DnsLookupAllFn,
  type HttpRequestExecutor,
} from './ssrf-guard';
import { sanitizeToCleanMarkdown } from './web-sanitizer';

interface CircuitBreakerLike {
  readonly status: { state: string; failureCount: number };
  call<T>(fn: () => Promise<T>): Promise<T>;
}

type CircuitBreakerConstructor = new (opts: {
  failureThreshold?: number;
  recoveryMs?: number;
  serviceName?: string;
}) => CircuitBreakerLike;

// eslint-disable-next-line @typescript-eslint/no-require-imports
const CircuitBreaker = require('../circuit-breaker') as CircuitBreakerConstructor;

export const DEFAULT_TIER3_TTL_SECONDS = 24 * 60 * 60; // 24h

export class SpendCapExceededError extends Error {
  readonly providerId: string;
  constructor(providerId: string, message: string) {
    super(message);
    this.name = 'SpendCapExceededError';
    this.providerId = providerId;
  }
}

export interface WebProviderCommonOptions {
  readonly store: RagStore;
  readonly apiKey?: string;
  readonly spendPolicy?: SpendGuardPolicy;
  readonly defaultTtlSeconds?: number;
  readonly failureThreshold?: number;
  readonly recoveryMs?: number;
  readonly dnsResolver?: DnsLookupAllFn;
  readonly requestExecutor?: HttpRequestExecutor;
}

export interface BraveFetchOptions extends WebProviderCommonOptions {
  readonly searchCostUsd?: number;
  readonly searchEndpoint?: string;
}

export class BraveFetchProvider implements WebFetcherProvider {
  readonly id = 'brave-fetch';
  readonly spendPolicy: SpendGuardPolicy;

  private readonly store: RagStore;
  private readonly apiKey: string;
  private readonly searchCostUsd: number;
  private readonly searchEndpoint: string;
  private readonly defaultTtlSeconds: number;
  private readonly breaker: CircuitBreakerLike;
  private readonly dnsResolver?: DnsLookupAllFn;
  private readonly requestExecutor?: HttpRequestExecutor;

  constructor(options: BraveFetchOptions) {
    this.store = options.store;
    this.apiKey = options.apiKey ?? '';
    this.spendPolicy = options.spendPolicy ?? { maxDailyUsd: 0.5, maxCallsPerDay: 50 };
    this.searchCostUsd = options.searchCostUsd ?? 0.005; // $5 / 1k Brave queries
    this.searchEndpoint = options.searchEndpoint ?? 'https://api.search.brave.com/res/v1/web/search';
    this.defaultTtlSeconds = options.defaultTtlSeconds ?? DEFAULT_TIER3_TTL_SECONDS;
    this.dnsResolver = options.dnsResolver;
    this.requestExecutor = options.requestExecutor;
    this.breaker = new CircuitBreaker({
      failureThreshold: options.failureThreshold ?? 3,
      recoveryMs: options.recoveryMs ?? 60_000,
      serviceName: this.id,
    });
  }

  get circuitStatus(): { state: string; failureCount: number } {
    return this.breaker.status;
  }

  async search(
    query: string,
    opts: { readonly limit: number; readonly signal?: AbortSignal }
  ): Promise<readonly WebSearchHit[]> {
    if (!this.apiKey) {
      throw new Error('BraveFetchProvider requires an API key for web search');
    }
    const budget = this.store.tryConsumeWebBudget(this.id, this.spendPolicy, this.searchCostUsd);
    if (!budget.allowed) {
      throw new SpendCapExceededError(this.id, budget.reason ?? 'Daily spend cap exceeded');
    }

    return this.breaker.call(async () => {
      const url = new URL(this.searchEndpoint);
      url.searchParams.set('q', query);
      url.searchParams.set('count', String(Math.min(10, Math.max(1, opts.limit))));

      const res = await ssrfSafeFetch(url.toString(), {
        method: 'GET',
        headers: {
          'X-Subscription-Token': this.apiKey,
        },
        acceptJson: true,
        signal: opts.signal,
        dnsResolver: this.dnsResolver,
        requestExecutor: this.requestExecutor,
      });

      const parsed = JSON.parse(res.bodyText) as {
        web?: { results?: Array<{ url?: string; title?: string; description?: string; age?: string }> };
      };
      const items = parsed.web?.results ?? [];
      return items
        .filter((it): it is { url: string; title?: string; description?: string; age?: string } =>
          typeof it.url === 'string' && it.url.length > 0
        )
        .slice(0, opts.limit)
        .map((it) => ({
          url: it.url,
          title: it.title ?? it.url,
          snippet: it.description ?? '',
          publishedAt: it.age,
        }));
    });
  }

  async fetchPage(
    url: string,
    opts: { readonly maxBytes: number; readonly timeoutMs: number; readonly signal?: AbortSignal }
  ): Promise<SanitizedWebPage> {
    // Direct page fetch incurs $0 provider API fee, still counts toward daily call safety budget
    const budget = this.store.tryConsumeWebBudget(this.id, this.spendPolicy, 0);
    if (!budget.allowed) {
      throw new SpendCapExceededError(this.id, budget.reason ?? 'Daily call cap exceeded');
    }

    return this.breaker.call(async () => {
      const res = await ssrfSafeFetch(url, {
        method: 'GET',
        maxBytes: opts.maxBytes || DEFAULT_MAX_BYTES,
        totalTimeoutMs: opts.timeoutMs || DEFAULT_TOTAL_TIMEOUT_MS,
        signal: opts.signal,
        dnsResolver: this.dnsResolver,
        requestExecutor: this.requestExecutor,
      });

      const clean = sanitizeToCleanMarkdown(res.bodyText, res.contentType, res.finalUrl);
      return {
        canonicalUrl: res.finalUrl,
        title: clean.title,
        markdown: clean.markdown,
        contentHash: clean.contentHash,
        simhash64: clean.simhash64,
        fetchedAt: Date.now(),
        ttlSeconds: this.defaultTtlSeconds,
        statusCode: res.statusCode,
      };
    });
  }

  async dispose(): Promise<void> {}
}

export interface FirecrawlOptions extends WebProviderCommonOptions {
  readonly searchCostUsd?: number;
  readonly scrapeCostUsd?: number;
  readonly baseUrl?: string;
}

export class FirecrawlProvider implements WebFetcherProvider {
  readonly id = 'firecrawl';
  readonly spendPolicy: SpendGuardPolicy;

  private readonly store: RagStore;
  private readonly apiKey: string;
  private readonly searchCostUsd: number;
  private readonly scrapeCostUsd: number;
  private readonly baseUrl: string;
  private readonly defaultTtlSeconds: number;
  private readonly breaker: CircuitBreakerLike;
  private readonly dnsResolver?: DnsLookupAllFn;
  private readonly requestExecutor?: HttpRequestExecutor;

  constructor(options: FirecrawlOptions) {
    this.store = options.store;
    this.apiKey = options.apiKey ?? '';
    this.spendPolicy = options.spendPolicy ?? { maxDailyUsd: 1.0, maxCallsPerDay: 50 };
    this.searchCostUsd = options.searchCostUsd ?? 0.01;
    this.scrapeCostUsd = options.scrapeCostUsd ?? 0.01;
    this.baseUrl = (options.baseUrl ?? 'https://api.firecrawl.dev/v2').replace(/\/+$/, '');
    this.defaultTtlSeconds = options.defaultTtlSeconds ?? DEFAULT_TIER3_TTL_SECONDS;
    this.dnsResolver = options.dnsResolver;
    this.requestExecutor = options.requestExecutor;
    this.breaker = new CircuitBreaker({
      failureThreshold: options.failureThreshold ?? 3,
      recoveryMs: options.recoveryMs ?? 60_000,
      serviceName: this.id,
    });
  }

  async search(
    query: string,
    opts: { readonly limit: number; readonly signal?: AbortSignal }
  ): Promise<readonly WebSearchHit[]> {
    if (!this.apiKey) {
      throw new Error('FirecrawlProvider requires an API key');
    }
    const budget = this.store.tryConsumeWebBudget(this.id, this.spendPolicy, this.searchCostUsd);
    if (!budget.allowed) {
      throw new SpendCapExceededError(this.id, budget.reason ?? 'Daily spend cap exceeded');
    }

    return this.breaker.call(async () => {
      const clampedLimit = Math.min(5, Math.max(1, opts.limit));
      const res = await ssrfSafeFetch(`${this.baseUrl}/search`, {
        method: 'POST',
        headers: {
          Authorization: `Bearer ${this.apiKey}`,
          'Content-Type': 'application/json',
        },
        body: JSON.stringify({ query, limit: clampedLimit }),
        acceptJson: true,
        signal: opts.signal,
        dnsResolver: this.dnsResolver,
        requestExecutor: this.requestExecutor,
      });

      const parsed = JSON.parse(res.bodyText) as {
        success?: boolean;
        error?: string;
        data?:
          | Array<{ url?: string; title?: string; description?: string; metadata?: { title?: string } }>
          | { web?: Array<{ url?: string; title?: string; description?: string; metadata?: { title?: string } }> };
      };
      if (parsed.success === false) {
        throw new Error(parsed.error ?? 'Firecrawl search returned success=false');
      }
      const rawItems = Array.isArray(parsed.data)
        ? parsed.data
        : Array.isArray(parsed.data?.web)
          ? parsed.data.web
          : [];
      return rawItems
        .filter(
          (d): d is { url: string; title?: string; description?: string; metadata?: { title?: string } } =>
            Boolean(d) && typeof d.url === 'string' && d.url.length > 0
        )
        .slice(0, clampedLimit)
        .map((d) => ({
          url: d.url,
          title: d.title ?? d.metadata?.title ?? d.url,
          snippet: d.description ?? '',
        }));
    });
  }

  async fetchPage(
    url: string,
    opts: { readonly maxBytes: number; readonly timeoutMs: number; readonly signal?: AbortSignal }
  ): Promise<SanitizedWebPage> {
    if (!this.apiKey) {
      throw new Error('FirecrawlProvider requires an API key');
    }
    const budget = this.store.tryConsumeWebBudget(this.id, this.spendPolicy, this.scrapeCostUsd);
    if (!budget.allowed) {
      throw new SpendCapExceededError(this.id, budget.reason ?? 'Daily spend cap exceeded');
    }

    return this.breaker.call(async () => {
      const res = await ssrfSafeFetch(`${this.baseUrl}/scrape`, {
        method: 'POST',
        headers: {
          Authorization: `Bearer ${this.apiKey}`,
          'Content-Type': 'application/json',
        },
        body: JSON.stringify({ url, formats: ['markdown'], onlyMainContent: true }),
        totalTimeoutMs: opts.timeoutMs || DEFAULT_TOTAL_TIMEOUT_MS,
        maxBytes: opts.maxBytes || DEFAULT_MAX_BYTES,
        acceptJson: true,
        signal: opts.signal,
        dnsResolver: this.dnsResolver,
        requestExecutor: this.requestExecutor,
      });

      const parsed = JSON.parse(res.bodyText) as {
        success?: boolean;
        error?: string;
        data?: {
          markdown?: string;
          metadata?: { title?: string; sourceURL?: string; url?: string; statusCode?: number };
        };
      };
      if (parsed.success === false) {
        throw new Error(parsed.error ?? 'Firecrawl scrape returned success=false');
      }
      const rawMd = parsed.data?.markdown ?? '';
      const clean = sanitizeToCleanMarkdown(
        rawMd,
        'text/markdown',
        parsed.data?.metadata?.title ?? url
      );
      return {
        canonicalUrl: parsed.data?.metadata?.sourceURL ?? parsed.data?.metadata?.url ?? url,
        title: clean.title,
        markdown: clean.markdown,
        contentHash: clean.contentHash,
        simhash64: clean.simhash64,
        fetchedAt: Date.now(),
        ttlSeconds: this.defaultTtlSeconds,
        statusCode: parsed.data?.metadata?.statusCode ?? 200,
      };
    });
  }

  async dispose(): Promise<void> {}
}
