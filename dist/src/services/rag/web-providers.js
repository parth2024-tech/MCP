"use strict";
Object.defineProperty(exports, "__esModule", { value: true });
exports.FirecrawlProvider = exports.BraveFetchProvider = exports.SpendCapExceededError = exports.DEFAULT_TIER3_TTL_SECONDS = void 0;
const ssrf_guard_1 = require("./ssrf-guard");
const web_sanitizer_1 = require("./web-sanitizer");
// eslint-disable-next-line @typescript-eslint/no-require-imports
const CircuitBreaker = require('../circuit-breaker');
exports.DEFAULT_TIER3_TTL_SECONDS = 24 * 60 * 60; // 24h
class SpendCapExceededError extends Error {
    providerId;
    constructor(providerId, message) {
        super(message);
        this.name = 'SpendCapExceededError';
        this.providerId = providerId;
    }
}
exports.SpendCapExceededError = SpendCapExceededError;
class BraveFetchProvider {
    id = 'brave-fetch';
    spendPolicy;
    store;
    apiKey;
    searchCostUsd;
    searchEndpoint;
    defaultTtlSeconds;
    breaker;
    dnsResolver;
    requestExecutor;
    constructor(options) {
        this.store = options.store;
        this.apiKey = options.apiKey ?? '';
        this.spendPolicy = options.spendPolicy ?? { maxDailyUsd: 0.5, maxCallsPerDay: 50 };
        this.searchCostUsd = options.searchCostUsd ?? 0.005; // $5 / 1k Brave queries
        this.searchEndpoint = options.searchEndpoint ?? 'https://api.search.brave.com/res/v1/web/search';
        this.defaultTtlSeconds = options.defaultTtlSeconds ?? exports.DEFAULT_TIER3_TTL_SECONDS;
        this.dnsResolver = options.dnsResolver;
        this.requestExecutor = options.requestExecutor;
        this.breaker = new CircuitBreaker({
            failureThreshold: options.failureThreshold ?? 3,
            recoveryMs: options.recoveryMs ?? 60_000,
            serviceName: this.id,
        });
    }
    get circuitStatus() {
        return this.breaker.status;
    }
    async search(query, opts) {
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
            const res = await (0, ssrf_guard_1.ssrfSafeFetch)(url.toString(), {
                method: 'GET',
                headers: {
                    'X-Subscription-Token': this.apiKey,
                },
                acceptJson: true,
                signal: opts.signal,
                dnsResolver: this.dnsResolver,
                requestExecutor: this.requestExecutor,
            });
            const parsed = JSON.parse(res.bodyText);
            const items = parsed.web?.results ?? [];
            return items
                .filter((it) => typeof it.url === 'string' && it.url.length > 0)
                .slice(0, opts.limit)
                .map((it) => ({
                url: it.url,
                title: it.title ?? it.url,
                snippet: it.description ?? '',
                publishedAt: it.age,
            }));
        });
    }
    async fetchPage(url, opts) {
        // Direct page fetch incurs $0 provider API fee, still counts toward daily call safety budget
        const budget = this.store.tryConsumeWebBudget(this.id, this.spendPolicy, 0);
        if (!budget.allowed) {
            throw new SpendCapExceededError(this.id, budget.reason ?? 'Daily call cap exceeded');
        }
        return this.breaker.call(async () => {
            const res = await (0, ssrf_guard_1.ssrfSafeFetch)(url, {
                method: 'GET',
                maxBytes: opts.maxBytes || ssrf_guard_1.DEFAULT_MAX_BYTES,
                totalTimeoutMs: opts.timeoutMs || ssrf_guard_1.DEFAULT_TOTAL_TIMEOUT_MS,
                signal: opts.signal,
                dnsResolver: this.dnsResolver,
                requestExecutor: this.requestExecutor,
            });
            const clean = (0, web_sanitizer_1.sanitizeToCleanMarkdown)(res.bodyText, res.contentType, res.finalUrl);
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
    async dispose() { }
}
exports.BraveFetchProvider = BraveFetchProvider;
class FirecrawlProvider {
    id = 'firecrawl';
    spendPolicy;
    store;
    apiKey;
    searchCostUsd;
    scrapeCostUsd;
    baseUrl;
    defaultTtlSeconds;
    breaker;
    dnsResolver;
    requestExecutor;
    constructor(options) {
        this.store = options.store;
        this.apiKey = options.apiKey ?? '';
        this.spendPolicy = options.spendPolicy ?? { maxDailyUsd: 1.0, maxCallsPerDay: 50 };
        this.searchCostUsd = options.searchCostUsd ?? 0.01;
        this.scrapeCostUsd = options.scrapeCostUsd ?? 0.01;
        this.baseUrl = (options.baseUrl ?? 'https://api.firecrawl.dev/v2').replace(/\/+$/, '');
        this.defaultTtlSeconds = options.defaultTtlSeconds ?? exports.DEFAULT_TIER3_TTL_SECONDS;
        this.dnsResolver = options.dnsResolver;
        this.requestExecutor = options.requestExecutor;
        this.breaker = new CircuitBreaker({
            failureThreshold: options.failureThreshold ?? 3,
            recoveryMs: options.recoveryMs ?? 60_000,
            serviceName: this.id,
        });
    }
    async search(query, opts) {
        if (!this.apiKey) {
            throw new Error('FirecrawlProvider requires an API key');
        }
        const budget = this.store.tryConsumeWebBudget(this.id, this.spendPolicy, this.searchCostUsd);
        if (!budget.allowed) {
            throw new SpendCapExceededError(this.id, budget.reason ?? 'Daily spend cap exceeded');
        }
        return this.breaker.call(async () => {
            const clampedLimit = Math.min(5, Math.max(1, opts.limit));
            const res = await (0, ssrf_guard_1.ssrfSafeFetch)(`${this.baseUrl}/search`, {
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
            const parsed = JSON.parse(res.bodyText);
            if (parsed.success === false) {
                throw new Error(parsed.error ?? 'Firecrawl search returned success=false');
            }
            const rawItems = Array.isArray(parsed.data)
                ? parsed.data
                : Array.isArray(parsed.data?.web)
                    ? parsed.data.web
                    : [];
            return rawItems
                .filter((d) => Boolean(d) && typeof d.url === 'string' && d.url.length > 0)
                .slice(0, clampedLimit)
                .map((d) => ({
                url: d.url,
                title: d.title ?? d.metadata?.title ?? d.url,
                snippet: d.description ?? '',
            }));
        });
    }
    async fetchPage(url, opts) {
        if (!this.apiKey) {
            throw new Error('FirecrawlProvider requires an API key');
        }
        const budget = this.store.tryConsumeWebBudget(this.id, this.spendPolicy, this.scrapeCostUsd);
        if (!budget.allowed) {
            throw new SpendCapExceededError(this.id, budget.reason ?? 'Daily spend cap exceeded');
        }
        return this.breaker.call(async () => {
            const res = await (0, ssrf_guard_1.ssrfSafeFetch)(`${this.baseUrl}/scrape`, {
                method: 'POST',
                headers: {
                    Authorization: `Bearer ${this.apiKey}`,
                    'Content-Type': 'application/json',
                },
                body: JSON.stringify({ url, formats: ['markdown'], onlyMainContent: true }),
                totalTimeoutMs: opts.timeoutMs || ssrf_guard_1.DEFAULT_TOTAL_TIMEOUT_MS,
                maxBytes: opts.maxBytes || ssrf_guard_1.DEFAULT_MAX_BYTES,
                acceptJson: true,
                signal: opts.signal,
                dnsResolver: this.dnsResolver,
                requestExecutor: this.requestExecutor,
            });
            const parsed = JSON.parse(res.bodyText);
            if (parsed.success === false) {
                throw new Error(parsed.error ?? 'Firecrawl scrape returned success=false');
            }
            const rawMd = parsed.data?.markdown ?? '';
            const clean = (0, web_sanitizer_1.sanitizeToCleanMarkdown)(rawMd, 'text/markdown', parsed.data?.metadata?.title ?? url);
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
    async dispose() { }
}
exports.FirecrawlProvider = FirecrawlProvider;
