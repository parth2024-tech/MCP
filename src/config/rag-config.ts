import path from 'path';

const { getRepoRoot } = require('../utils/ase-home') as { getRepoRoot: (start?: string) => string };

export interface RagRuntimeConfig {
  readonly defaultDbPath: string;
  readonly braveApiKey: string;
  readonly firecrawlApiKey: string;
  readonly allowWebFallbackByDefault: boolean;
  readonly defaultMaxTokens: number;
}

export function getRagRuntimeConfig(): RagRuntimeConfig {
  const repoRoot = getRepoRoot();
  const configuredDb = process.env.ASE_RAG_DB_PATH?.trim();
  const defaultDbPath = configuredDb
    ? path.resolve(repoRoot, configuredDb)
    : path.join(repoRoot, '.cache', 'rag-tier1.db');

  const parsedTokens = Number.parseInt(process.env.ASE_RAG_MAX_TOKENS ?? '2400', 10);
  const defaultMaxTokens =
    Number.isFinite(parsedTokens) && parsedTokens >= 200 && parsedTokens <= 8000
      ? parsedTokens
      : 2400;

  return {
    defaultDbPath,
    braveApiKey: process.env.BRAVE_API_KEY?.trim() ?? '',
    firecrawlApiKey: process.env.FIRECRAWL_API_KEY?.trim() ?? '',
    allowWebFallbackByDefault: process.env.ASE_RAG_ALLOW_WEB_FALLBACK !== 'false',
    defaultMaxTokens,
  };
}
