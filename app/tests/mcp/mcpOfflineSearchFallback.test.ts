import { afterEach, beforeEach, describe, expect, spyOn, test } from 'bun:test';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { setUserDataDirOverride } from '@openliri/infra/environment';
import { RegistryHub } from '@openliri/mcp/marketplace/RegistryHub';
import type { SearchResult } from '@openliri/mcp/marketplace/types';

function makeAdapter(
  id: string,
  options: {
    networkSearch?: boolean;
    search: () => Promise<SearchResult[]>;
  }
) {
  return {
    id,
    registryType: 'third_party' as const,
    sourceRegistry: 'github' as const,
    displayName: id,
    ...(options.networkSearch !== undefined
      ? { networkSearch: options.networkSearch }
      : {}),
    search: options.search,
    getServerDetail: async () => null,
    getCategories: async () => [],
    buildInstallConfig: async () => null,
  } as never;
}

const sampleResult: SearchResult = {
  server: {
    name: 'cached-server',
    title: 'Cached Server',
    description: 'cached',
    registry: 'official',
    author: 'official',
    categories: [],
    isOfficial: true,
    installTypes: ['npm'],
    rating: 0,
    installCount: 0,
    lastUpdated: '',
    protocolVersion: '2025-11-25',
  },
  score: 1,
};

let root: string;
beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), 'liri-mcp-offline-'));
  setUserDataDirOverride(root);
});
afterEach(() => {
  setUserDataDirOverride(null);
  rmSync(root, { recursive: true, force: true });
});

describe('MCP 离线搜索缓存回退（#342）', () => {
  test('全部网络适配器失败且无结果时 RegistryHub.search 抛错', async () => {
    const hub = new RegistryHub(true);
    hub.registerAdapter(
      makeAdapter('failing-net', {
        search: async () => {
          throw new Error('offline');
        },
      })
    );
    hub.registerAdapter(
      makeAdapter('local-empty', {
        networkSearch: false,
        search: async () => [],
      })
    );

    await expect(hub.search({ query: 'x' })).rejects.toThrow(
      '所有 MCP 注册表搜索失败'
    );
  });

  test('存在成功的网络适配器结果时不抛错', async () => {
    const hub = new RegistryHub(true);
    hub.registerAdapter(
      makeAdapter('failing-net', {
        search: async () => {
          throw new Error('offline');
        },
      })
    );
    hub.registerAdapter(
      makeAdapter('ok-net', {
        search: async () => [sampleResult],
      })
    );

    const results = await hub.search({ query: 'x' });
    expect(results).toEqual([sampleResult]);
  });

  test('MCPMarketplace 搜索失败时回退上一轮缓存结果', async () => {
    const { MCPMarketplace } =
      await import('@openliri/mcp/marketplace/MCPMarketplace');
    const marketplace = new MCPMarketplace();
    const searchSpy = spyOn(marketplace.registryHub, 'search');
    const params = { query: 'offline', registry: 'official' as const };

    searchSpy.mockImplementation(async () => [sampleResult]);
    expect(await marketplace.search(params)).toEqual([sampleResult]);

    searchSpy.mockImplementation(async () => {
      throw new Error('network down');
    });
    expect(await marketplace.search(params)).toEqual([sampleResult]);
  });
});
