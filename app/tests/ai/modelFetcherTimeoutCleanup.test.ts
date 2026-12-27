// MIT License
// Copyright (c) 2026 190615273@qq.com

/**
 * Issue #1098：ModelFetcher 云拉取超时定时器必须在失败路径清理并覆盖响应体读取。
 */
import { describe, expect, it } from 'bun:test';
import { fetchModels } from '../../src/ai/providers/ModelFetcher.js';

describe('ModelFetcher 超时定时器清理（Issue #1098）', () => {
  it('fetch 抛错时仍清理超时定时器', async () => {
    const originalSetTimeout = globalThis.setTimeout;
    const originalClearTimeout = globalThis.clearTimeout;
    const originalFetch = globalThis.fetch;
    const cleared: unknown[] = [];

    globalThis.setTimeout = (() =>
      ({ fakeTimer: true }) as unknown as ReturnType<
        typeof setTimeout
      >) as unknown as typeof setTimeout;
    globalThis.clearTimeout = ((id: unknown) => {
      cleared.push(id);
    }) as typeof clearTimeout;
    globalThis.fetch = (async () => {
      throw new Error('network down');
    }) as unknown as typeof fetch;

    try {
      const result = await fetchModels(
        'https://example.test',
        'key',
        undefined,
        'openai'
      );
      expect('error' in result).toBe(true);
      expect(cleared.length).toBeGreaterThan(0);
    } finally {
      globalThis.setTimeout = originalSetTimeout;
      globalThis.clearTimeout = originalClearTimeout;
      globalThis.fetch = originalFetch;
    }
  });

  it('clearTimeout 发生在响应体 json 读取之后', async () => {
    const originalSetTimeout = globalThis.setTimeout;
    const originalClearTimeout = globalThis.clearTimeout;
    const originalFetch = globalThis.fetch;
    const events: string[] = [];

    globalThis.setTimeout = (() => {
      events.push('setTimeout');
      return { fakeTimer: true } as unknown as ReturnType<typeof setTimeout>;
    }) as unknown as typeof setTimeout;
    globalThis.clearTimeout = (() => {
      events.push('clearTimeout');
    }) as typeof clearTimeout;
    globalThis.fetch = (async () =>
      ({
        ok: true,
        status: 200,
        json: async () => {
          events.push('json');
          return { data: [] };
        },
      }) as unknown as Response) as typeof fetch;

    try {
      const result = await fetchModels(
        'https://example.test',
        'key',
        undefined,
        'openai'
      );
      expect('error' in result).toBe(false);
      expect(events).toContain('json');
      expect(events.lastIndexOf('clearTimeout')).toBeGreaterThan(
        events.indexOf('json')
      );
    } finally {
      globalThis.setTimeout = originalSetTimeout;
      globalThis.clearTimeout = originalClearTimeout;
      globalThis.fetch = originalFetch;
    }
  });
});
