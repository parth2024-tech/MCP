import crypto from 'crypto';
import fs from 'fs';
import os from 'os';
import path from 'path';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StdioClientTransport } from '@modelcontextprotocol/sdk/client/stdio.js';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { chunkCodeFile, chunkMarkdownFile, sha256Hex } from '../src/services/rag/chunker';
import { createPinnedEmbeddingProvider } from '../src/services/rag/pinned-embedder-adapter';
import { RagStore } from '../src/services/rag/rag-store';
import type { ParentSectionInput } from '../src/types/rag-providers';

function parseFirstJsonContent(result: unknown): Record<string, unknown> {
  const res = result as { content?: Array<{ type: string; text?: string }>; isError?: boolean };
  if (res.isError) {
    throw new Error(`MCP tool returned error: ${res.content?.[0]?.text ?? 'unknown'}`);
  }
  const rawText = res.content?.[0]?.text ?? '';
  const stripped = rawText.replace(/^\[CACHED\]\n/, '');
  return JSON.parse(stripped) as Record<string, unknown>;
}

describe('Live MCP Server Integration Smoke Test (dist/ase-mcp-server.js)', () => {
  let tmpAseHome: string;
  let client: Client;
  let transport: StdioClientTransport;

  beforeAll(async () => {
    const repoRoot = path.resolve(__dirname, '..');
    const distEntry = path.join(repoRoot, 'dist', 'ase-mcp-server.js');
    if (!fs.existsSync(distEntry)) {
      throw new Error(`Missing built MCP entrypoint at ${distEntry}; run npm run build first`);
    }

    tmpAseHome = fs.mkdtempSync(path.join(os.tmpdir(), 'ase-mcp-smoke-'));
    const ragDbPath = path.join(tmpAseHome, 'rag.db');

    // Seed isolated production-layout $ASE_HOME/rag.db with 2 real documents using the pinned embedder
    const embedder = await createPinnedEmbeddingProvider();
    const store = new RagStore(ragDbPath);
    try {
      store.verifyOrInitModelMeta(embedder.pin);
      const countTokens = (t: string): number => embedder.countWordPieces(t);

      const authSrc = [
        'export class AuthMiddleware {',
        '  validateToken(agentToken: string): boolean {',
        '    // AuthMiddleware verifies signed HMAC agent_token credentials per request.',
        '    return agentToken.includes(".");',
        '  }',
        '}',
      ].join('\n');
      const chunkedCode = chunkCodeFile('src/middleware/AuthMiddleware.ts', authSrc, {
        tier: 1,
        version: 'HEAD',
        knownRepoFiles: new Set(['src/middleware/AuthMiddleware.ts']),
        countTokens,
      });

      const codeParents: ParentSectionInput[] = [];
      for (const p of chunkedCode.parents) {
        const children = [];
        for (const c of p.children) {
          children.push({ ...c, embedding: await embedder.embed(c.indexedText) });
        }
        codeParents.push({
          sectionKey: p.sectionKey,
          headingPath: p.headingPath,
          startLine: p.startLine,
          endLine: p.endLine,
          tokenCount: p.tokenCount,
          content: p.content,
          children,
        });
      }
      store.upsertDocument({
        tier: 1,
        authorityRank: 100,
        canonicalUri: 'src/middleware/AuthMiddleware.ts',
        sourceKind: 'code',
        title: 'AuthMiddleware.ts',
        version: 'HEAD',
        contentHash: sha256Hex(authSrc),
        updatedAt: Date.now(),
        expiresAt: null,
        parents: codeParents,
        nodes: chunkedCode.nodes,
        edges: chunkedCode.edges,
      });

      const adrMd = '# ADR 0003: Exact Cosine Search\n\nDefault skill routing uses exact cosine search over Float32Array instead of HNSW.\n';
      const chunkedAdr = chunkMarkdownFile('docs/adr/0003-exact.md', adrMd, {
        tier: 1,
        sourceKind: 'adr',
        version: 'HEAD',
        knownRepoFiles: new Set(['docs/adr/0003-exact.md']),
        countTokens,
      });
      const adrParents: ParentSectionInput[] = [];
      for (const p of chunkedAdr.parents) {
        const children = [];
        for (const c of p.children) {
          children.push({ ...c, embedding: await embedder.embed(c.indexedText) });
        }
        adrParents.push({
          sectionKey: p.sectionKey,
          headingPath: p.headingPath,
          startLine: p.startLine,
          endLine: p.endLine,
          tokenCount: p.tokenCount,
          content: p.content,
          children,
        });
      }
      store.upsertDocument({
        tier: 1,
        authorityRank: 90,
        canonicalUri: 'docs/adr/0003-exact.md',
        sourceKind: 'adr',
        title: 'ADR 0003',
        version: 'HEAD',
        contentHash: sha256Hex(adrMd),
        updatedAt: Date.now(),
        expiresAt: null,
        parents: adrParents,
        nodes: chunkedAdr.nodes,
        edges: chunkedAdr.edges,
      });
    } finally {
      store.close();
    }

    const env: Record<string, string> = {};
    for (const [k, v] of Object.entries(process.env)) {
      if (v !== undefined) env[k] = v;
    }
    env.ASE_HOME = tmpAseHome;
    env.ASE_METRICS_PORT = '0';
    env.ASE_AUTH_REQUIRED = 'true';
    env.NODE_ENV = 'production';
    env.NEO4J_PASSWORD = crypto.randomBytes(16).toString('hex');
    delete env.ASE_RAG_DB_PATH;

    transport = new StdioClientTransport({
      command: process.execPath,
      args: [distEntry],
      cwd: repoRoot,
      env,
      stderr: 'pipe',
    });

    client = new Client(
      { name: 'rag-mcp-smoke-test', version: '1.0.0' },
      { capabilities: {} }
    );
    await client.connect(transport);
  }, 30_000);

  afterAll(async () => {
    try {
      await client?.close();
    } catch {
      // ignore teardown errors
    }
    if (tmpAseHome) {
      fs.rmSync(tmpAseHome, { recursive: true, force: true });
    }
  });

  it('lists MCP gateway tools, discovers rag_query, authenticates, and executes HIT and ABSTAIN calls over stdio JSON-RPC', async () => {
    // 1. tools/list
    const listRes = await client.listTools();
    const toolNames = listRes.tools.map((t) => t.name);
    expect(toolNames).toContain('search_tools');
    expect(toolNames).toContain('invoke_tool');

    // 2. search_tools discovery of rag_query
    const searchRes = await client.callTool({
      name: 'search_tools',
      arguments: {
        query: 'hybrid rag retrieval codebase architecture citations grounding',
        top_k: 5,
      },
    });
    const searchText = (searchRes.content as Array<{ text?: string }>)?.[0]?.text ?? '';
    expect(searchText).toContain('rag_query');

    // 3. Authenticate developer token via register_agent (proves role capability allows rag_query)
    const regRes = await client.callTool({
      name: 'register_agent',
      arguments: {
        agent_id: 'mcp-smoke-dev',
        role: 'developer',
      },
    });
    const regJson = parseFirstJsonContent(regRes);
    const agentToken = String(regJson.agent_token ?? '');
    expect(agentToken.length).toBeGreaterThan(10);

    // 4. invoke_tool -> rag_query local HIT + deterministic verification
    const hitRes = await client.callTool({
      name: 'invoke_tool',
      arguments: {
        tool_name: 'rag_query',
        tool_input: {
          query: 'How does AuthMiddleware validate signed agent_token credentials?',
          allow_web_fallback: false,
          draft_answer:
            'AuthMiddleware validates signed HMAC agent_token credentials inside src/middleware/AuthMiddleware.ts [E1].',
          agent_token: agentToken,
        },
      },
    });
    const hitPayload = parseFirstJsonContent(hitRes);
    expect((hitPayload.gateDecision as { decision: string }).decision).toBe('HIT');
    const evidence = hitPayload.evidence as Array<{ canonicalUri: string; citationId: string }>;
    expect(evidence.length).toBeGreaterThanOrEqual(1);
    expect(evidence[0].canonicalUri).toBe('src/middleware/AuthMiddleware.ts');
    expect(evidence[0].citationId).toBe('[E1]');
    expect((hitPayload.verificationReport as { ok: boolean }).ok).toBe(true);
    expect((hitPayload.telemetry as { totalPackedTokens: number }).totalPackedTokens).toBeGreaterThan(0);

    // 5. Direct tools/call -> rag_query internal trap -> fail-closed ABSTAIN
    const abstainRes = await client.callTool({
      name: 'rag_query',
      arguments: {
        query: 'How does src/services/nonexistent-vault.ts operate in this repository?',
        allow_web_fallback: false,
        agent_token: agentToken,
      },
    });
    const abstainPayload = parseFirstJsonContent(abstainRes);
    expect((abstainPayload.gateDecision as { decision: string }).decision).toBe('ABSTAIN');
    expect((abstainPayload.abstentionResponse as { abstained: boolean }).abstained).toBe(true);
    expect(abstainPayload.evidence).toEqual([]);

    // 6. Facade invoke_tool -> rag_query end-to-end
    const facadeRes = await client.callTool({
      name: 'invoke_tool',
      arguments: {
        tool_name: 'rag_query',
        tool_input: {
          query: 'How does AuthMiddleware work?',
          allow_web_fallback: false,
          agent_token: agentToken,
        },
      },
    });
    const facadePayload = parseFirstJsonContent(facadeRes);
    expect((facadePayload.gateDecision as { decision: string }).decision).toBe('HIT');
  }, 30_000);
});
