import { describe, it, expect, vi } from 'vitest';
import { CacheMiddleware } from '../src/middleware/CacheMiddleware.js';
import type { ToolContext } from '../src/middleware/Pipeline.js';

function makeContext(name: unknown, args: Record<string, unknown> = {}) {
  const cacheStore = new Map<string, unknown>();
  const cache = {
    get: vi.fn((k: string, a: unknown) => cacheStore.get(`${k}:${JSON.stringify(a)}`)),
    set: vi.fn((k: string, a: unknown, v: unknown) => {
      cacheStore.set(`${k}:${JSON.stringify(a)}`, v);
    }),
  };
  const metrics = { increment: vi.fn() };
  const container = {
    resolve: vi.fn((token: string) => {
      if (token === 'SessionToolCache') return cache;
      if (token === 'MetricsService') return metrics;
      return {};
    }),
  };

  const context = {
    container,
    reqId: 'test-req-1',
    name,
    args,
    extra: {},
  } as unknown as ToolContext;

  return { context, cache };
}

describe('CacheMiddleware', () => {
  const middleware = new CacheMiddleware();

  it('caches invoke_tool wrapping rag_query', async () => {
    const { context, cache } = makeContext('invoke_tool', {
      tool_name: 'rag_query',
      tool_input: { query: 'test' },
    });

    await middleware.handle(context, async () => {
      context.handled = true;
      context.result = { content: [{ type: 'text', text: 'ok' }] };
    });

    expect(cache.get).toHaveBeenCalledTimes(1);
    expect(cache.set).toHaveBeenCalledTimes(1);
  });

  it('bypasses session cache for invoke_tool wrapping stateful loop tool and spoke tool', async () => {
    const loopCtx = makeContext('invoke_tool', {
      tool_name: 'run_goal_loop',
      tool_input: { goal: 'test' },
    });
    await middleware.handle(loopCtx.context, async () => {
      loopCtx.context.handled = true;
      loopCtx.context.result = { content: [{ type: 'text', text: 'ok' }] };
    });
    expect(loopCtx.cache.get).not.toHaveBeenCalled();
    expect(loopCtx.cache.set).not.toHaveBeenCalled();

    const spokeCtx = makeContext('invoke_tool', {
      name: 'api_anything__list_sites',
      args: {},
    });
    await middleware.handle(spokeCtx.context, async () => {
      spokeCtx.context.handled = true;
      spokeCtx.context.result = { content: [{ type: 'text', text: 'ok' }] };
    });
    expect(spokeCtx.cache.get).not.toHaveBeenCalled();
    expect(spokeCtx.cache.set).not.toHaveBeenCalled();
  });

  it('does not throw when tool name is undefined or non-string', async () => {
    const { context, cache } = makeContext(undefined, {});
    await expect(
      middleware.handle(context, async () => {
        context.handled = true;
        context.result = { content: [{ type: 'text', text: 'ok' }] };
      }),
    ).resolves.toBeUndefined();
    expect(cache.get).not.toHaveBeenCalled();
    expect(cache.set).not.toHaveBeenCalled();
  });
});
