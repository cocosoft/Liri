/**
 * T9：扩展能力 grant、MCP server 生命周期协调、市场审核/版本回滚审计。
 */
import { afterEach, describe, expect, it } from 'bun:test';

import {
  PLUGIN_CAPABILITIES_IMPLEMENTED,
  WORKBENCH_EXTENSION_CAPABILITIES,
  decideWorkbenchExtensionCapabilities,
} from '@openliri/plugins/utils/pluginCapabilities';
import { getMCPServerManager } from '@openliri/mcp/MCPServerManager';
import { WorkbenchExtensionHost } from '../../src/extension/WorkbenchExtensionHost';
import { ExtensionMarketplace } from '../../src/extension/ExtensionMarketplace';
import {
  WorkbenchExtensionMcpCoordinator,
  workbenchExtensionMcpCoordinator,
} from '../../src/extension/WorkbenchExtensionMcp';
import type { MCPServerConfig } from '@openliri/mcp/types';

function manifest(version = '1.0.0') {
  return {
    manifestVersion: 1,
    id: 'third-party.crm',
    name: 'CRM',
    version,
    moduleId: 'ext.third-party.crm',
    workbench: {
      group: 'modules',
      nav: {
        label: { default: 'CRM', zh: '客户管理', en: 'CRM' },
      },
      ui: {
        mode: 'iframe',
        entry: 'https://plugin-host.example/crm/index.html',
        apiVersion: 1,
      },
    },
    mcp: { servers: ['crm-mcp'] },
    skills: ['crm-workflow'],
    capabilities: ['tools', 'config', 'workbench.ui', 'mcp.client', 'network'],
    permissions: ['network:crm.example.com'],
    integrity: { signature: 'sig', publisher: 'pub' },
  };
}

afterEach(() => {
  workbenchExtensionMcpCoordinator.unregister('third-party.crm');
});

describe('T9 扩展能力 grant（fail-closed）', () => {
  it('词汇表包含 workbench.ui / mcp.client / tools / config / network，events 仍不承诺', () => {
    expect([...WORKBENCH_EXTENSION_CAPABILITIES]).toEqual(
      expect.arrayContaining([
        'tools',
        'config',
        'workbench.ui',
        'mcp.client',
        'network',
      ])
    );
    expect([...PLUGIN_CAPABILITIES_IMPLEMENTED]).not.toContain('events');
    const denied = decideWorkbenchExtensionCapabilities({
      declared: ['tools', 'workbench.ui'],
      granted: ['tools'],
      enforce: true,
    });
    expect(denied.allowed).toBe(false);
    expect(denied.missing).toEqual(['workbench.ui']);
    const unknown = decideWorkbenchExtensionCapabilities({
      declared: ['tools', 'kernel.root'],
      granted: ['tools', 'kernel.root'],
      enforce: false,
    });
    expect(unknown.allowed).toBe(false);
    expect(unknown.unknown).toEqual(['kernel.root']);
  });
});

describe('T9 扩展 MCP 生命周期协调', () => {
  it('注册前校验审批/冲突；注册成功可列出；卸载移除服务器', () => {
    const manager = getMCPServerManager();
    const calls: string[] = [];
    const coordinator = new WorkbenchExtensionMcpCoordinator(
      {
        listServers: () => [],
        addServer: (name) => {
          calls.push(`add:${name}`);
          manager.addServer(name, config(name));
        },
        removeServer: (name) => {
          calls.push(`remove:${name}`);
          manager.removeServer(name);
        },
      },
      () => true
    );
    const config = (name: string): MCPServerConfig => ({
      type: 'stdio',
      command: 'echo',
      args: [name],
    });
    const result = coordinator.register(
      'third-party.crm',
      ['crm-mcp'],
      { 'crm-mcp': config('crm-mcp') }
    );
    expect(result.ok).toBe(true);
    expect(result.registered).toEqual(['crm-mcp']);
    expect(calls).toEqual(['add:crm-mcp']);
    expect(coordinator.getOwnedServers('third-party.crm')).toEqual(['crm-mcp']);

    // 其他扩展不能抢占同名 server
    const conflict = coordinator.register(
      'other.ext',
      ['crm-mcp'],
      { 'crm-mcp': config('crm-mcp') }
    );
    expect(conflict.ok).toBe(false);
    expect(conflict.errors?.[0]).toContain('already owned');

    expect(coordinator.unregister('third-party.crm')).toBe(1);
    expect(calls).toEqual(['add:crm-mcp', 'remove:crm-mcp']);
  });

  it('启动审批拒绝时 fail-closed，不调用 addServer', () => {
    const calls: string[] = [];
    const coordinator = new WorkbenchExtensionMcpCoordinator(
      {
        listServers: () => [],
        addServer: (name) => calls.push(`add:${name}`),
        removeServer: (name) => calls.push(`remove:${name}`),
      },
      () => false
    );
    const result = coordinator.register(
      'ext.approval',
      ['approval-mcp'],
      {
        'approval-mcp': { type: 'stdio', command: 'echo', args: [] },
      }
    );
    expect(result.ok).toBe(false);
    expect(result.errors?.join(' ')).toContain('launch approval denied');
    expect(calls).toEqual([]);
  });
});

describe('T9 扩展 Host 与 MCP 生命周期协调', () => {
  it('load 注册 manifest.mcp.servers，unload 清理；MCP 注册失败时 load 失败', async () => {
    const calls: string[] = [];
    const coordinator = new WorkbenchExtensionMcpCoordinator(
      {
        listServers: () => [],
        addServer: (name) => calls.push(`add:${name}`),
        removeServer: (name) => calls.push(`remove:${name}`),
      },
      () => true
    );
    const host = new WorkbenchExtensionHost(undefined, {
      mcp: {
        coordinator,
        configs: () => ({
          'crm-mcp': { type: 'stdio', command: 'echo', args: [] },
        }),
      },
    });
    const m = manifest('1.0.0');
    expect(host.install(m).ok).toBe(true);
    expect(
      host.grant(m.id, [
        ...(m.capabilities ?? []),
        ...(m.permissions ?? []),
      ]).ok
    ).toBe(true);
    expect(host.enable(m.id).ok).toBe(true);
    expect((await host.load(m.id)).ok).toBe(true);
    expect(calls).toEqual(['add:crm-mcp']);
    expect(await host.unload(m.id)).toBe(true);
    expect(calls).toEqual(['add:crm-mcp', 'remove:crm-mcp']);

    const deniedCoordinator = new WorkbenchExtensionMcpCoordinator(
      {
        listServers: () => [],
        addServer: () => {},
        removeServer: () => {},
      },
      () => false
    );
    const deniedHost = new WorkbenchExtensionHost(undefined, {
      mcp: {
        coordinator: deniedCoordinator,
        configs: () => ({
          'crm-mcp': { type: 'stdio', command: 'echo', args: [] },
        }),
      },
    });
    expect(deniedHost.install(m).ok).toBe(true);
    expect(
      deniedHost.grant(m.id, [
        ...(m.capabilities ?? []),
        ...(m.permissions ?? []),
      ]).ok
    ).toBe(true);
    expect(deniedHost.enable(m.id).ok).toBe(true);
    const loaded = await deniedHost.load(m.id);
    expect(loaded.ok).toBe(false);
    expect(deniedHost.getState(m.id)).toBe('enabled');
  });
});

describe('T9 市场审核 / 版本更新 / 回滚审计', () => {
  it('缺少签名拒绝；更新保留旧版本；rollback 恢复旧版本并写审计', async () => {
    const host = new WorkbenchExtensionHost();
    const market = new ExtensionMarketplace(host, { requireSignature: true });

    const unsigned = manifest();
    delete (unsigned as { integrity?: unknown }).integrity;
    const rejected = market.review(unsigned);
    expect(rejected.approved).toBe(false);
    expect(rejected.errors.join(' ')).toContain('integrity.signature');

    expect(market.install(manifest('1.0.0')).ok).toBe(true);
    const updated = await market.update(manifest('2.0.0'));
    expect(updated.ok).toBe(true);
    expect(updated.rollbackAvailable).toBe(true);
    expect(
      host.list().find((r) => r.manifest.id === 'third-party.crm')?.manifest
        .version
    ).toBe('2.0.0');

    expect(await market.rollback('third-party.crm')).toEqual({ ok: true });
    expect(
      host.list().find((r) => r.manifest.id === 'third-party.crm')?.manifest
        .version
    ).toBe('1.0.0');
    const actions = market.listAudit().map((e) => e.action);
    expect(actions).toContain('update');
    expect(actions).toContain('rollback');
  });
});
