import fs from 'fs';
import path from 'path';

const { getAseHome, getRepoRoot } = require('../utils/ase-home') as {
  getAseHome: () => string;
  getRepoRoot: (start?: string) => string;
};

export interface RagRuntimeConfig {
  readonly defaultDbPath: string;
  readonly aseHomeDbPath: string;
  readonly braveApiKey: string;
  readonly firecrawlApiKey: string;
  readonly allowWebFallbackByDefault: boolean;
  readonly defaultMaxTokens: number;
  readonly maxSearchResults: number;
  readonly maxFetchPages: number;
}

export function getRagRuntimeConfig(): RagRuntimeConfig {
  const repoRoot = getRepoRoot();
  const aseHomeDbPath = path.join(getAseHome(), 'rag.db');
  const cacheFallbackDbPath = path.join(repoRoot, '.cache', 'rag-tier1.db');
  const configuredDb = process.env.ASE_RAG_DB_PATH?.trim();

  let defaultDbPath: string;
  if (configuredDb) {
    defaultDbPath = path.resolve(repoRoot, configuredDb);
  } else if (fs.existsSync(aseHomeDbPath)) {
    defaultDbPath = aseHomeDbPath;
  } else if (fs.existsSync(cacheFallbackDbPath)) {
    defaultDbPath = cacheFallbackDbPath;
  } else {
    defaultDbPath = aseHomeDbPath;
  }

  const parsedTokens = Number.parseInt(process.env.ASE_RAG_MAX_TOKENS ?? '2400', 10);
  const defaultMaxTokens =
    Number.isFinite(parsedTokens) && parsedTokens >= 200 && parsedTokens <= 8000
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
