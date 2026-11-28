"use strict";
var __importDefault = (this && this.__importDefault) || function (mod) {
    return (mod && mod.__esModule) ? mod : { "default": mod };
};
Object.defineProperty(exports, "__esModule", { value: true });
exports.getRagRuntimeConfig = getRagRuntimeConfig;
const fs_1 = __importDefault(require("fs"));
const path_1 = __importDefault(require("path"));
const { getAseHome, getRepoRoot } = require('../utils/ase-home');
function getRagRuntimeConfig() {
    const repoRoot = getRepoRoot();
    const aseHomeDbPath = path_1.default.join(getAseHome(), 'rag.db');
    const cacheFallbackDbPath = path_1.default.join(repoRoot, '.cache', 'rag-tier1.db');
    const configuredDb = process.env.ASE_RAG_DB_PATH?.trim();
    let defaultDbPath;
    if (configuredDb) {
        defaultDbPath = path_1.default.resolve(repoRoot, configuredDb);
    }
    else if (fs_1.default.existsSync(aseHomeDbPath)) {
        defaultDbPath = aseHomeDbPath;
    }
    else if (fs_1.default.existsSync(cacheFallbackDbPath)) {
        defaultDbPath = cacheFallbackDbPath;
    }
    else {
        defaultDbPath = aseHomeDbPath;
    }
    const parsedTokens = Number.parseInt(process.env.ASE_RAG_MAX_TOKENS ?? '2400', 10);
    const defaultMaxTokens = Number.isFinite(parsedTokens) && parsedTokens >= 200 && parsedTokens <= 8000
        ? parsedTokens
        : 2400;
    const parsedSearch = Number.parseInt(process.env.ASE_RAG_MAX_SEARCH_RESULTS ?? '3', 10);
    const maxSearchResults = Number.isFinite(parsedSearch)
        ? Math.min(5, Math.max(1, parsedSearch))
        : 3;
    const parsedFetch = Number.parseInt(process.env.ASE_RAG_MAX_FETCH_PAGES ?? '2', 10);
    const maxFetchPages = Number.isFinite(parsedFetch)
        ? Math.min(3, Math.max(1, parsedFetch))
        : 2;
    return {
        defaultDbPath,
        aseHomeDbPath,
        braveApiKey: process.env.BRAVE_API_KEY?.trim() ?? '',
        firecrawlApiKey: process.env.FIRECRAWL_API_KEY?.trim() ?? '',
        allowWebFallbackByDefault: process.env.ASE_RAG_ALLOW_WEB_FALLBACK !== 'false',
        defaultMaxTokens,
        maxSearchResults,
        maxFetchPages,
    };
}
