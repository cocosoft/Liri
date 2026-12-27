/**
 * 插件市场本地缓存回载回归（#111）
 *
 * 缓存回载不得丢失 `type`，且版本必须按语义版本升序（getLatestVersion 依赖末项最新）。
 */
import { afterEach, beforeEach, describe, expect, test } from 'bun:test';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { setUserDataDirOverride } from '@openliri/infra/environment';
import type { PluginMarketplace } from '@openliri/plugins/marketplace';

let root: string;

interface BunServer {
  port: number;
  stop(closeActiveConnections?: boolean): void;
}

beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), 'liri-plugin-cache-'));
  setUserDataDirOverride(root);
});

afterEach(() => {
  setUserDataDirOverride(null);
  try {
    rmSync(root, { recursive: true, force: true });
  } catch {
    // 清理失败不影响断言
  }
});

async function loadClassName(): Promise<typeof PluginMarketplace> {
  const mod = await import('@openliri/plugins/marketplace');
  return mod.PluginMarketplace;
}

describe('PluginMarketplace.loadLocalCache（#111）', () => {
  test('回载保留 type，且乱序 versions 按语义版本排序', async () => {
    const cacheDir = join(root, 'plugins', 'cache');
    mkdirSync(cacheDir, { recursive: true });
    writeFileSync(
      join(cacheDir, 'marketplace-catalog-meta.json'),
      JSON.stringify({ cachedAt: Date.now(), ttlMs: 3600 * 1000 }),
      'utf-8'
    );
    writeFileSync(
      join(cacheDir, 'marketplace-catalog.json'),
      JSON.stringify([
        {
          id: 'py-plugin',
          name: 'Python Plugin',
          description: 'demo',
          version: '1.0.0',
          author: 'tester',
          tags: ['python'],
          downloads: 1,
          rating: 4,
          updatedAt: '2026-01-01T00:00:00Z',
          type: 'python',
          versions: [
            { version: '2.0.0', publishedAt: '2026-02-01T00:00:00Z' },
            { version: '1.10.0', publishedAt: '2026-01-10T00:00:00Z' },
            { version: '1.2.0', publishedAt: '2026-01-02T00:00:00Z' },
          ],
        },
      ]),
      'utf-8'
    );

    const PluginMarketplaceClass = await loadClassName();
    const marketplace = new PluginMarketplaceClass();

    expect(marketplace.getPlugin('py-plugin')?.type).toBe('python');
    expect(marketplace.getLatestVersion('py-plugin')).toBe('2.0.0');
    expect(
      marketplace.getPluginVersions('py-plugin').map((v) => v.version)
    ).toEqual(['1.2.0', '1.10.0', '2.0.0']);
  });

  test('坏缓存条目被跳过，缺字段条目补默认值且搜索不崩溃', async () => {
    const cacheDir = join(root, 'plugins', 'cache');
    mkdirSync(cacheDir, { recursive: true });
    writeFileSync(
      join(cacheDir, 'marketplace-catalog-meta.json'),
      JSON.stringify({ cachedAt: Date.now(), ttlMs: 3600 * 1000 }),
      'utf-8'
    );
    writeFileSync(
      join(cacheDir, 'marketplace-catalog.json'),
      JSON.stringify([
        { id: 'broken' },
        { id: 'partial', name: 'Partial', version: '1.0.0' },
      ]),
      'utf-8'
    );

    const PluginMarketplaceClass = await loadClassName();
    const marketplace = new PluginMarketplaceClass();

    expect(marketplace.getPlugin('broken')).toBeUndefined();
    expect(marketplace.getPlugin('partial')?.description).toBe('');
    expect(marketplace.getPlugin('partial')?.tags).toEqual([]);
    expect(
      marketplace.search({ query: 'zzz', page: 1, pageSize: 10 }).plugins
    ).toEqual([]);
  });

  test('目录文件缺失/损坏时 isCacheValid=false 且 TTL=0', async () => {
    const cacheDir = join(root, 'plugins', 'cache');
    mkdirSync(cacheDir, { recursive: true });
    writeFileSync(
      join(cacheDir, 'marketplace-catalog-meta.json'),
      JSON.stringify({ cachedAt: Date.now(), ttlMs: 3600 * 1000 }),
      'utf-8'
    );
    const PluginMarketplaceClass = await loadClassName();
    const missing = new PluginMarketplaceClass();
    expect(missing.isCacheValid()).toBe(false);
    expect(missing.getCacheTimeToLive()).toBe(0);

    writeFileSync(
      join(cacheDir, 'marketplace-catalog.json'),
      '{broken-json',
      'utf-8'
    );
    const corrupted = new PluginMarketplaceClass();
    expect(corrupted.isCacheValid()).toBe(false);
    expect(corrupted.getCacheTimeToLive()).toBe(0);

    writeFileSync(
      join(cacheDir, 'marketplace-catalog.json'),
      JSON.stringify([
        {
          id: 'valid-plugin',
          name: 'Valid Plugin',
          description: 'cached',
          version: '1.0.0',
          author: 'tester',
          tags: [],
          downloads: 0,
          rating: 0,
          updatedAt: '2026-01-01T00:00:00Z',
        },
      ]),
      'utf-8'
    );
    const valid = new PluginMarketplaceClass();
    expect(valid.isCacheValid()).toBe(true);
    expect(valid.getCacheTimeToLive()).toBeGreaterThan(0);
  });

  test('过期缓存仍回载并在远端失败时返回', async () => {
    const cacheDir = join(root, 'plugins', 'cache');
    mkdirSync(cacheDir, { recursive: true });
    writeFileSync(
      join(cacheDir, 'marketplace-catalog-meta.json'),
      JSON.stringify({
        cachedAt: Date.now() - 2 * 3600 * 1000,
        ttlMs: 3600 * 1000,
      }),
      'utf-8'
    );
    writeFileSync(
      join(cacheDir, 'marketplace-catalog.json'),
      JSON.stringify([
        {
          id: 'stale-plugin',
          name: 'Stale Plugin',
          description: 'cached',
          version: '1.0.0',
          author: 'tester',
          tags: ['demo'],
          downloads: 1,
          rating: 4,
          updatedAt: '2026-01-01T00:00:00Z',
        },
      ]),
      'utf-8'
    );

    const PluginMarketplaceClass = await loadClassName();
    const offline = new PluginMarketplaceClass();
    expect(offline.getPlugin('stale-plugin')).toBeDefined();

    const server = (
      Bun as unknown as {
        serve(options: {
          port: number;
          hostname: string;
          fetch: () => Response;
        }): BunServer;
      }
    ).serve({
      port: 0,
      hostname: '127.0.0.1',
      fetch: () => new Response('error', { status: 500 }),
    });
    try {
      const remote = new PluginMarketplaceClass(
        `http://127.0.0.1:${server.port}/plugins`
      );
      const result = await remote.searchSynced({
        query: '',
        page: 1,
        pageSize: 10,
      });
      expect(result.plugins.map((p) => p.id)).toEqual(['stale-plugin']);
    } finally {
      server.stop(true);
    }
  });
});
