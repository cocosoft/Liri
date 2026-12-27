/**
 * 插件市场远程目录同步回归（#151）
 */
import { afterEach, beforeEach, describe, expect, test } from 'bun:test';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { setUserDataDirOverride } from '@openliri/infra/environment';
import type { PluginMarketplace as PluginMarketplaceType } from '@openliri/plugins/marketplace';

interface BunServer {
  port: number;
  stop(closeActiveConnections?: boolean): void;
}

let root: string;
let server: BunServer | null = null;
let createMarketplace: (url: string) => PluginMarketplaceType;

const CATALOG = [
  {
    id: 'remote-plugin',
    name: 'Remote Plugin',
    description: 'from server',
    version: '1.0.0',
    author: 'tester',
    tags: ['demo'],
    downloads: 3,
    rating: 4,
    updatedAt: '2026-01-01T00:00:00Z',
  },
];

beforeEach(async () => {
  root = mkdtempSync(join(tmpdir(), 'liri-plugin-sync-'));
  setUserDataDirOverride(root);
  const { PluginMarketplace } = await import('@openliri/plugins/marketplace');
  createMarketplace = (url) => new PluginMarketplace(url);
});

afterEach(() => {
  setUserDataDirOverride(null);
  try {
    server?.stop(true);
  } catch {
    // 已停止
  }
  server = null;
  try {
    rmSync(root, { recursive: true, force: true });
  } catch {
    // 清理失败不影响断言
  }
});

function startCatalogServer(
  status = 200,
  getCatalog: () => unknown[] = () => CATALOG
) {
  let requests = 0;
  server = (
    Bun as unknown as {
      serve(options: {
        port: number;
        hostname: string;
        fetch: () => Response | Promise<Response>;
      }): BunServer;
    }
  ).serve({
    port: 0,
    hostname: '127.0.0.1',
    fetch() {
      requests += 1;
      if (status !== 200) return new Response('error', { status });
      return Response.json(getCatalog(), {
        headers: { etag: `"v${requests}"` },
      });
    },
  });
  return {
    url: `http://127.0.0.1:${server.port}/plugins`,
    requests: () => requests,
  };
}

describe('PluginMarketplace.searchSynced（#151）', () => {
  test('首次搜索同步远程目录并返回插件，TTL 内二次搜索命中缓存', async () => {
    const { url, requests } = startCatalogServer();
    const marketplace = createMarketplace(url);

    const first = await marketplace.searchSynced({
      query: '',
      page: 1,
      pageSize: 10,
    });
    expect(first.plugins.map((p) => p.id)).toEqual(['remote-plugin']);
    expect(requests()).toBe(1);

    const second = await marketplace.searchSynced({
      query: '',
      page: 1,
      pageSize: 10,
    });
    expect(second.plugins.map((p) => p.id)).toEqual(['remote-plugin']);
    expect(requests()).toBe(1);
  });

  test('远端失败时返回本地缓存/空结果且不抛错', async () => {
    const { url } = startCatalogServer(500);
    const marketplace = createMarketplace(url);
    const result = await marketplace.searchSynced({
      query: 'demo',
      page: 1,
      pageSize: 10,
    });
    expect(result.plugins).toEqual([]);
    expect(result.total).toBe(0);
  });

  test('坏条目与缺字段条目被归一化/过滤，不导致搜索崩溃', async () => {
    let catalog: unknown[] = [
      { id: 'broken' },
      {
        id: 'partial',
        name: 'Partial Plugin',
        version: '1.0.0',
        versions: [
          { version: '2.0.0', publishedAt: '2026-03-01T00:00:00Z' },
          { version: 'bad' },
        ],
      },
      CATALOG[0],
    ];
    const { url } = startCatalogServer(200, () => catalog);
    const marketplace = createMarketplace(url);

    const result = await marketplace.searchSynced({
      query: 'zzz',
      page: 1,
      pageSize: 10,
    });
    expect(result.plugins).toEqual([]);
    expect(marketplace.getPlugin('broken')).toBeUndefined();
    const partial = marketplace.getPlugin('partial');
    expect(partial?.description).toBe('');
    expect(partial?.tags).toEqual([]);
    expect(marketplace.getLatestVersion('partial')).toBe('2.0.0');
    expect(marketplace.getPlugin('remote-plugin')).toBeDefined();
    expect(
      marketplace.search({ query: 'partial', page: 1, pageSize: 10 }).plugins
    ).toHaveLength(1);
  });

  test('非法 page/pageSize 被归一化并返回正确分页', () => {
    const marketplace = createMarketplace('http://127.0.0.1:1/plugins');
    const mk = (id: string) => ({
      id,
      name: id,
      description: '',
      version: '1.0.0',
      author: 'a',
      tags: [],
      downloads: 0,
      rating: 0,
      updatedAt: '2026-01-01',
    });
    marketplace.registerPlugin(mk('a'));
    marketplace.registerPlugin(mk('b'));
    marketplace.registerPlugin(mk('c'));

    const negativePage = marketplace.search({ page: -3, pageSize: 20 });
    expect(negativePage.page).toBe(1);
    expect(negativePage.plugins.map((p) => p.id)).toEqual(['a', 'b', 'c']);

    const negativeSize = marketplace.search({ page: 1, pageSize: -5 });
    expect(negativeSize.pageSize).toBe(1);
    expect(negativeSize.plugins).toHaveLength(1);

    const hugeSize = marketplace.search({ page: 1, pageSize: 999 });
    expect(hugeSize.pageSize).toBe(100);

    const outOfRange = marketplace.search({ page: 99, pageSize: 20 });
    expect(outOfRange.page).toBe(1);
    expect(outOfRange.plugins).toHaveLength(3);
  });

  test('新鲜缓存元数据但目录缺失时仍请求远端', async () => {
    const cacheDir = join(root, 'plugins', 'cache');
    mkdirSync(cacheDir, { recursive: true });
    writeFileSync(
      join(cacheDir, 'marketplace-catalog-meta.json'),
      JSON.stringify({ cachedAt: Date.now(), ttlMs: 3600 * 1000 }),
      'utf-8'
    );
    const { url, requests } = startCatalogServer();
    const marketplace = createMarketplace(url);
    const result = await marketplace.searchSynced({
      query: '',
      page: 1,
      pageSize: 10,
    });
    expect(requests()).toBe(1);
    expect(result.plugins.map((p) => p.id)).toEqual(['remote-plugin']);
  });

  test('新鲜缓存元数据但目录 JSON 损坏时仍请求远端', async () => {
    const cacheDir = join(root, 'plugins', 'cache');
    mkdirSync(cacheDir, { recursive: true });
    writeFileSync(
      join(cacheDir, 'marketplace-catalog-meta.json'),
      JSON.stringify({ cachedAt: Date.now(), ttlMs: 3600 * 1000 }),
      'utf-8'
    );
    writeFileSync(
      join(cacheDir, 'marketplace-catalog.json'),
      '{broken-json',
      'utf-8'
    );
    const { url, requests } = startCatalogServer();
    const marketplace = createMarketplace(url);
    const result = await marketplace.searchSynced({
      query: '',
      page: 1,
      pageSize: 10,
    });
    expect(requests()).toBe(1);
    expect(result.plugins.map((p) => p.id)).toEqual(['remote-plugin']);
  });

  test('注册入口保存副本，外部修改不影响内部状态', () => {
    const marketplace = createMarketplace('http://127.0.0.1:1/plugins');
    const inputPlugin = {
      ...CATALOG[0],
      id: 'input-plugin',
      name: 'Input Name',
      tags: ['demo'],
    };
    marketplace.registerPlugin(inputPlugin);
    inputPlugin.name = 'Hacked Input';
    inputPlugin.tags.push('evil');
    expect(marketplace.getPlugin('input-plugin')?.name).toBe('Input Name');
    expect(marketplace.getPlugin('input-plugin')?.tags).toEqual(['demo']);

    const inputVersion = {
      version: '1.0.0',
      publishedAt: '2026-01-01',
      dependencies: [{ name: 'dep-a', version: '*' }],
    };
    marketplace.registerPluginVersion('input-plugin', inputVersion);
    inputVersion.version = '9.9.9';
    inputVersion.dependencies[0]!.name = 'evil';
    expect(marketplace.getLatestVersion('input-plugin')).toBe('1.0.0');
    expect(
      marketplace.getPluginVersions('input-plugin')[0]!.dependencies![0]!.name
    ).toBe('dep-a');
  });

  test('市场查询与版本接口返回副本，修改不影响内部状态', () => {
    const marketplace = createMarketplace('http://127.0.0.1:1/plugins');
    marketplace.registerPlugin({
      ...CATALOG[0],
      id: 'clone-plugin',
      name: 'Original Name',
      tags: ['demo'],
    });
    marketplace.registerPluginVersion('clone-plugin', {
      version: '1.0.0',
      publishedAt: '2026-01-01',
      dependencies: [{ name: 'dep-a', version: '*' }],
    });

    const plugin = marketplace.getPlugin('clone-plugin')!;
    plugin.name = 'Hacked';
    plugin.tags.push('evil');
    expect(marketplace.getPlugin('clone-plugin')?.name).toBe('Original Name');
    expect(marketplace.getPlugin('clone-plugin')?.tags).toEqual(['demo']);

    const versions = marketplace.getPluginVersions('clone-plugin');
    versions[0]!.version = '9.9.9';
    versions[0]!.dependencies![0]!.name = 'evil';
    expect(marketplace.getLatestVersion('clone-plugin')).toBe('1.0.0');
    expect(
      marketplace.getPluginVersions('clone-plugin')[0]!.dependencies![0]!.name
    ).toBe('dep-a');

    const searched = marketplace.search({ query: '', page: 1, pageSize: 10 });
    searched.plugins[0]!.name = 'Hacked Search';
    expect(marketplace.getPlugin('clone-plugin')?.name).toBe('Original Name');
  });

  test('远端重复版本条目去重并保留后出现数据', async () => {
    const { url } = startCatalogServer(200, () => [
      {
        ...CATALOG[0],
        versions: [
          { version: '1.0.0', publishedAt: '2026-01-01' },
          { version: '0.9.0', publishedAt: '2025-01-01' },
          { version: '1.0.0', publishedAt: '2026-02-01' },
        ],
      },
    ]);
    const marketplace = createMarketplace(url);
    await marketplace.searchSynced({ query: '', page: 1, pageSize: 10 });
    const versions = marketplace.getPluginVersions('remote-plugin');
    expect(versions.map((v) => v.version)).toEqual(['0.9.0', '1.0.0']);
    expect(versions[1]!.publishedAt).toBe('2026-02-01');
  });

  test('getCategories 大小写不敏感聚合', () => {
    const marketplace = createMarketplace('http://127.0.0.1:1/plugins');
    marketplace.registerPlugin({ ...CATALOG[0], id: 'a', tags: ['Tools'] });
    marketplace.registerPlugin({ ...CATALOG[0], id: 'b', tags: ['tools'] });
    expect(marketplace.getCategories()).toEqual([{ name: 'Tools', count: 2 }]);
  });

  test('publishPluginVersion 新版本同步元数据，低版本不覆盖', () => {
    const marketplace = createMarketplace('http://127.0.0.1:1/plugins');
    marketplace.registerPlugin({
      ...CATALOG[0],
      id: 'pub-plugin',
      name: 'Old Name',
      description: 'old',
      author: 'old-author',
      tags: ['old'],
    });
    expect(
      marketplace.publishPluginVersion(
        'pub-plugin',
        'New Name',
        'new desc',
        'new-author',
        [' new ', 'new', ''],
        { version: '2.0.0', publishedAt: '2026-02-01' }
      )
    ).toBe(true);
    expect(marketplace.getPlugin('pub-plugin')).toEqual(
      expect.objectContaining({
        name: 'New Name',
        description: 'new desc',
        author: 'new-author',
        tags: ['new'],
        version: '2.0.0',
        updatedAt: '2026-02-01',
      })
    );

    marketplace.publishPluginVersion(
      'pub-plugin',
      'Lower Name',
      'lower desc',
      'lower-author',
      ['lower'],
      { version: '1.5.0', publishedAt: '2026-01-15' }
    );
    expect(marketplace.getPlugin('pub-plugin')).toEqual(
      expect.objectContaining({
        name: 'New Name',
        description: 'new desc',
        tags: ['new'],
        version: '2.0.0',
      })
    );
  });

  test('重复远端 id 不残留旧条目 versions', async () => {
    const { url } = startCatalogServer(200, () => [
      {
        ...CATALOG[0],
        id: 'dup-plugin',
        name: 'Old Dup',
        version: '1.0.0',
        versions: [{ version: '1.0.0', publishedAt: '2026-01-01' }],
      },
      {
        ...CATALOG[0],
        id: 'dup-plugin',
        name: 'New Dup',
        version: '2.0.0',
      },
    ]);
    const marketplace = createMarketplace(url);
    await marketplace.searchSynced({ query: '', page: 1, pageSize: 10 });
    expect(marketplace.getPlugin('dup-plugin')?.name).toBe('New Dup');
    expect(marketplace.getPluginVersions('dup-plugin')).toEqual([]);
    expect(marketplace.getLatestVersion('dup-plugin')).toBe('2.0.0');
  });

  test('搜索 query 与 author 自动 trim', () => {
    const marketplace = createMarketplace('http://127.0.0.1:1/plugins');
    marketplace.registerPlugin({
      ...CATALOG[0],
      author: 'tester',
    });
    expect(
      marketplace
        .search({ query: ' remote ', page: 1, pageSize: 10 })
        .plugins.map((p) => p.id)
    ).toEqual(['remote-plugin']);
    expect(
      marketplace
        .search({ author: ' tester ', page: 1, pageSize: 10 })
        .plugins.map((p) => p.id)
    ).toEqual(['remote-plugin']);
  });

  test('远端标签规范化且标签过滤大小写不敏感', async () => {
    const { url } = startCatalogServer(200, () => [
      { ...CATALOG[0], tags: [' demo ', 'demo', '', '  '] },
    ]);
    const marketplace = createMarketplace(url);
    await marketplace.searchSynced({ query: '', page: 1, pageSize: 10 });
    expect(marketplace.getPlugin('remote-plugin')?.tags).toEqual(['demo']);
    const filtered = marketplace.search({
      tags: ['DEMO'],
      page: 1,
      pageSize: 10,
    });
    expect(filtered.plugins.map((p) => p.id)).toEqual(['remote-plugin']);
  });

  test('getPluginVersions 返回副本，外部修改不影响内部状态', () => {
    const marketplace = createMarketplace('http://127.0.0.1:1/plugins');
    marketplace.registerPluginVersion('p', {
      version: '1.0.0',
      publishedAt: '2026-01-01',
    });
    const versions = marketplace.getPluginVersions('p');
    versions.push({
      version: '9.9.9',
      publishedAt: '2026-02-01',
    });
    versions.splice(0, versions.length);
    expect(marketplace.getPluginVersions('p').map((v) => v.version)).toEqual([
      '1.0.0',
    ]);
    expect(marketplace.getLatestVersion('p')).toBe('1.0.0');
  });

  test('版本比较支持预发布与 v 前缀', () => {
    const marketplace = createMarketplace('http://127.0.0.1:1/plugins');
    for (const version of ['1.0.0', '1.0.0-beta', '1.0.0-alpha']) {
      marketplace.registerPluginVersion('ver-plugin', {
        version,
        publishedAt: '2026-01-01',
      });
    }
    expect(
      marketplace.getPluginVersions('ver-plugin').map((v) => v.version)
    ).toEqual(['1.0.0-alpha', '1.0.0-beta', '1.0.0']);
    marketplace.registerPlugin({
      id: 'ver-plugin',
      name: 'Ver Plugin',
      description: '',
      version: '1.0.0',
      author: 'a',
      tags: [],
      downloads: 0,
      rating: 0,
      updatedAt: '2026-01-01',
    });
    expect(
      marketplace.checkForUpdates('ver-plugin', '1.0.0-beta')?.updateAvailable
    ).toBe(true);

    marketplace.registerPluginVersion('v-plugin', {
      version: '1.0.0',
      publishedAt: '2026-01-01',
    });
    marketplace.registerPluginVersion('v-plugin', {
      version: 'v1.0.1',
      publishedAt: '2026-01-02',
    });
    expect(marketplace.getLatestVersion('v-plugin')).toBe('v1.0.1');
  });

  test('热门与推荐插件 limit 归一化', () => {
    const marketplace = createMarketplace('http://127.0.0.1:1/plugins');
    const mk = (id: string, downloads: number, rating: number) => ({
      id,
      name: id,
      description: '',
      version: '1.0.0',
      author: 'a',
      tags: [],
      downloads,
      rating,
      updatedAt: '2026-01-01',
    });
    marketplace.registerPlugin(mk('top-a', 10, 1));
    marketplace.registerPlugin(mk('top-b', 20, 2));
    marketplace.registerPlugin(mk('top-c', 30, 3));

    expect(marketplace.getTopPlugins(-1)).toHaveLength(1);
    expect(marketplace.getTopPlugins(Number.NaN)).toHaveLength(3);
    expect(marketplace.getTopPlugins(999)).toHaveLength(3);
    expect(marketplace.getRecommendedPlugins(-1)).toHaveLength(1);
    expect(marketplace.getRecommendedPlugins(Number.NaN)).toHaveLength(3);
  });

  test('并发远端同步乱序响应不覆盖较新目录', async () => {
    const originalFetch = globalThis.fetch;
    let resolveFirst!: (response: Response) => void;
    let resolveSecond!: (response: Response) => void;
    let calls = 0;
    globalThis.fetch = ((_input: unknown, _init?: unknown) =>
      new Promise<Response>((resolve) => {
        calls++;
        if (calls === 1) resolveFirst = resolve;
        else resolveSecond = resolve;
      })) as unknown as typeof fetch;
    const responseFor = (id: string) =>
      new Response(
        JSON.stringify([
          {
            id,
            name: id,
            description: '',
            version: '1.0.0',
            author: 'a',
            tags: [],
            downloads: 0,
            rating: 0,
            updatedAt: '2026-01-01',
          },
        ]),
        { status: 200, headers: { 'Content-Type': 'application/json' } }
      );
    try {
      const marketplace = createMarketplace('http://race.test/plugins');
      const first = marketplace.searchSynced({
        query: '',
        page: 1,
        pageSize: 10,
      });
      const second = marketplace.searchSynced({
        query: '',
        page: 1,
        pageSize: 10,
      });
      expect(calls).toBe(2);
      resolveSecond(responseFor('new-plugin'));
      await second;
      resolveFirst(responseFor('old-plugin'));
      await first;
      expect(marketplace.getPlugin('new-plugin')).toBeDefined();
      expect(marketplace.getPlugin('old-plugin')).toBeUndefined();
    } finally {
      globalThis.fetch = originalFetch;
    }
  });

  test('updated 排序对非法日期安全', () => {
    const marketplace = createMarketplace('http://127.0.0.1:1/plugins');
    const base = {
      description: 'demo',
      version: '1.0.0',
      author: 'tester',
      tags: [],
      downloads: 0,
      rating: 0,
    };
    marketplace.registerPlugin({
      ...base,
      id: 'invalid-date',
      name: 'Invalid Date',
      updatedAt: 'not-a-date',
    });
    marketplace.registerPlugin({
      ...base,
      id: 'valid-date',
      name: 'Valid Date',
      updatedAt: '2026-01-01T00:00:00Z',
    });
    const result = marketplace.search({
      sortBy: 'updated',
      sortOrder: 'desc',
    });
    expect(result.plugins.map((p) => p.id)).toEqual([
      'valid-date',
      'invalid-date',
    ]);
  });

  test('再次同步后移除远端已下架插件', async () => {
    let catalog: unknown[] = [
      ...CATALOG,
      {
        ...CATALOG[0],
        id: 'removed-plugin',
        name: 'Removed Plugin',
      },
    ];
    const { url } = startCatalogServer(200, () => catalog);
    const marketplace = createMarketplace(url);
    const first = await marketplace.searchSynced({
      query: '',
      page: 1,
      pageSize: 10,
    });
    expect(first.plugins.map((p) => p.id).sort()).toEqual([
      'remote-plugin',
      'removed-plugin',
    ]);

    catalog = CATALOG;
    await marketplace.syncFromRemote(true);
    const second = marketplace.search({ query: '', page: 1, pageSize: 10 });
    expect(second.plugins.map((p) => p.id)).toEqual(['remote-plugin']);
  });
});
