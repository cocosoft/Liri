/**
 * MCP 市场手动配置持久化回归（#130）
 *
 * 锁住：ConfigWriter 支持 stdio/http 且保留 disabled、手动添加落盘并注册 manager、
 * 更新配置刷新 manager 连接实例、未安装更新报错。
 */
import { afterEach, beforeEach, describe, expect, spyOn, test } from 'bun:test';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { setUserDataDirOverride } from '@openliri/infra/environment';
import { getMCPServerManager } from '@openliri/mcp/MCPServerManager';
import type { MCPMarketplace as MCPMarketplaceType } from '@openliri/mcp/marketplace/MCPMarketplace';
import type { ConfigWriter as ConfigWriterType } from '@openliri/mcp/marketplace/ConfigWriter';

let root: string;
let marketplace: MCPMarketplaceType;
let writer: ConfigWriterType;
let createMarketplace: () => MCPMarketplaceType;
let createWriter: () => ConfigWriterType;
const manager = getMCPServerManager();
const createdNames: string[] = [];

beforeEach(async () => {
  root = mkdtempSync(join(tmpdir(), 'liri-mcp-config-'));
  setUserDataDirOverride(root);
  const { MCPMarketplace } =
    await import('@openliri/mcp/marketplace/MCPMarketplace');
  const { ConfigWriter } =
    await import('@openliri/mcp/marketplace/ConfigWriter');
  createMarketplace = () => new MCPMarketplace();
  createWriter = () => new ConfigWriter();
  marketplace = createMarketplace();
  writer = createWriter();
});
afterEach(() => {
  for (const name of createdNames.splice(0)) {
    manager.removeServer(name);
  }
  setUserDataDirOverride(null);
  try {
    rmSync(root, { recursive: true, force: true });
  } catch {
    // 清理失败不影响断言
  }
});

function readUserMcpJson(): {
  mcpServers: Record<string, Record<string, unknown>>;
} {
  return JSON.parse(readFileSync(join(root, 'user', 'mcp.json'), 'utf-8')) as {
    mcpServers: Record<string, Record<string, unknown>>;
  };
}

const httpConfig = {
  name: 'http-srv',
  command: '',
  args: [],
  env: {},
  type: 'http' as const,
  url: 'https://example.com/mcp',
  headers: { 'X-Custom': '1' },
};

describe('ConfigWriter（#130）', () => {
  test('http 配置按 type/url/headers 落盘并进入内存配置', async () => {
    await writer.install('http-srv', httpConfig);
    expect(readUserMcpJson().mcpServers['http-srv']).toEqual({
      type: 'http',
      url: 'https://example.com/mcp',
      headers: { 'X-Custom': '1' },
    });
    const { enhancedMcpConfigManager } =
      await import('@openliri/mcp/EnhancedMCPConfigManager');
    expect(enhancedMcpConfigManager.getConfig('http-srv')).toEqual(
      expect.objectContaining({
        type: 'http',
        url: 'https://example.com/mcp',
        scope: 'user',
      })
    );
  });

  test('stdio 配置落盘并在更新时保留 disabled 状态', async () => {
    writer = createWriter();
    await writer.install('stdio-srv', {
      name: 'stdio-srv',
      type: 'stdio',
      command: 'npx',
      args: ['-y', 'pkg'],
      env: { A: '1' },
    });
    expect(readUserMcpJson().mcpServers['stdio-srv']).toEqual({
      type: 'stdio',
      command: 'npx',
      args: ['-y', 'pkg'],
      env: { A: '1' },
    });

    await writer.toggle('stdio-srv', false);
    await writer.install('stdio-srv', {
      name: 'stdio-srv',
      type: 'stdio',
      command: 'bun',
      args: ['run', 'server.ts'],
      env: { A: '2' },
    });
    expect(readUserMcpJson().mcpServers['stdio-srv']).toEqual({
      type: 'stdio',
      command: 'bun',
      args: ['run', 'server.ts'],
      env: { A: '2' },
      disabled: true,
    });
  });
});

describe('MCPMarketplace 手动配置（#130）', () => {
  test('addManualServer 落盘、写 metadata 并注册 manager；重名抛错', async () => {
    createdNames.push('http-srv');
    await marketplace.addManualServer('http-srv', httpConfig, {
      title: 'HTTP 服务',
      description: '远程服务',
    });

    const stored = marketplace
      .getInstalledServers()
      .find((s) => s.name === 'http-srv');
    expect(stored).toEqual(
      expect.objectContaining({
        name: 'http-srv',
        title: 'HTTP 服务',
        description: '远程服务',
        installedFrom: 'third_party',
        sourceRegistry: 'manual',
      })
    );
    expect(stored?.config).toEqual(
      expect.objectContaining({
        type: 'http',
        url: 'https://example.com/mcp',
      })
    );
    expect(readUserMcpJson().mcpServers['http-srv']?.url).toBe(
      'https://example.com/mcp'
    );
    expect(manager.getServer('http-srv')?.getConfig()).toEqual(
      expect.objectContaining({
        type: 'http',
        url: 'https://example.com/mcp',
      })
    );

    await expect(
      marketplace.addManualServer('http-srv', httpConfig)
    ).rejects.toThrow();
  });

  test('uninstall 未安装服务器抛错', async () => {
    await expect(marketplace.uninstall('missing-server')).rejects.toThrow(
      '未安装'
    );
  });

  test('isServerEnabled 反映 toggleServer 状态', async () => {
    createdNames.push('toggle-srv');
    await marketplace.addManualServer('toggle-srv', {
      name: 'toggle-srv',
      type: 'stdio',
      command: 'npx',
      args: ['-y', 'pkg'],
      env: {},
    });
    expect(marketplace.isServerEnabled('toggle-srv')).toBe(true);
    expect(marketplace.isServerEnabled('unknown-srv')).toBe(false);

    await marketplace.toggleServer('toggle-srv', false);
    expect(marketplace.isServerEnabled('toggle-srv')).toBe(false);
    await marketplace.toggleServer('toggle-srv', true);
    expect(marketplace.isServerEnabled('toggle-srv')).toBe(true);
  });

  test('updateConfig 写配置失败时保持 store 与 manager 旧配置', async () => {
    createdNames.push('fail-edit-srv');
    await marketplace.addManualServer('fail-edit-srv', {
      name: 'fail-edit-srv',
      type: 'stdio',
      command: 'npx',
      args: ['old'],
      env: {},
    });
    const installSpy = spyOn(
      marketplace.configWriter,
      'install'
    ).mockImplementationOnce(async () => {
      throw new Error('write boom');
    });
    try {
      await expect(
        marketplace.updateConfig(
          'fail-edit-srv',
          { type: 'stdio', command: 'bun', args: ['new'], env: {} },
          { title: '新标题' }
        )
      ).rejects.toThrow('write boom');
    } finally {
      installSpy.mockRestore();
    }
    const stored = marketplace
      .getInstalledServers()
      .find((s) => s.name === 'fail-edit-srv');
    expect(stored?.title).not.toBe('新标题');
    expect(stored?.config).toEqual(
      expect.objectContaining({ command: 'npx', args: ['old'] })
    );
    expect(manager.getServer('fail-edit-srv')?.getConfig()).toEqual(
      expect.objectContaining({ command: 'npx', args: ['old'] })
    );
  });

  test('updateConfig 刷新 store/configWriter/manager，未安装抛错', async () => {
    createdNames.push('edit-srv');
    await marketplace.addManualServer('edit-srv', {
      name: 'edit-srv',
      type: 'stdio',
      command: 'npx',
      args: ['old'],
      env: {},
    });
    const before = manager.getServer('edit-srv');

    await marketplace.updateConfig(
      'edit-srv',
      { type: 'stdio', command: 'bun', args: ['new'], env: { K: 'v' } },
      { title: '已编辑', description: '新描述' }
    );
    const stored = marketplace
      .getInstalledServers()
      .find((s) => s.name === 'edit-srv');
    expect(stored?.title).toBe('已编辑');
    expect(stored?.description).toBe('新描述');
    expect(stored?.config).toEqual(
      expect.objectContaining({
        type: 'stdio',
        command: 'bun',
        args: ['new'],
        env: { K: 'v' },
      })
    );
    expect(readUserMcpJson().mcpServers['edit-srv']?.command).toBe('bun');
    const after = manager.getServer('edit-srv');
    expect(after).toBeDefined();
    expect(after).not.toBe(before);
    expect(after?.getConfig()).toEqual(
      expect.objectContaining({ command: 'bun', args: ['new'] })
    );

    await expect(
      marketplace.updateConfig('missing-srv', { command: 'npx' })
    ).rejects.toThrow();
  });
});
