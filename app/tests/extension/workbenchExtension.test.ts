/**
 * T8：Workbench manifest 校验 + WorkbenchExtensionHost 生命周期（fail-closed）。
 */
import { describe, expect, it } from 'bun:test';

import {
  HOST_BRIDGE_API_VERSION,
  handleHostBridgeMessage,
  validateWorkbenchExtensionManifest,
} from '@openliri/workbench-sdk';
import { WorkbenchExtensionHost } from '../../src/extension/WorkbenchExtensionHost';

function validManifest(overrides: Record<string, unknown> = {}) {
  return {
    id: 'third-party.crm',
    name: 'CRM',
    version: '1.0.0',
    moduleId: 'crm',
    workbench: {
      group: 'modules',
      nav: { labelKey: 'extensions.crm.title', icon: 'crm', order: 500 },
      ui: {
        mode: 'iframe',
        entry: 'https://plugin-host.example/crm/index.html',
        apiVersion: 1,
      },
    },
    mcp: { servers: ['crm-mcp'] },
    skills: ['crm-workflow'],
    capabilities: ['tools', 'workbench.ui', 'mcp.client'],
    permissions: ['network:crm.example.com'],
    settingsSchema: {},
    integrity: { signature: 'sig', publisher: 'publisher' },
    ...overrides,
  };
}

describe('WorkbenchExtension manifest 校验（T8）', () => {
  it('接受规格示例 manifest', () => {
    const result = validateWorkbenchExtensionManifest(validManifest());
    expect(result.ok).toBe(true);
    expect(result.manifest?.id).toBe('third-party.crm');
  });

  it('拒绝核心控制面覆盖、未知字段、非法 URL 与未签名 trusted 模式', () => {
    const core = validateWorkbenchExtensionManifest(
      validManifest({ moduleId: 'mcp' })
    );
    expect(core.ok).toBe(false);
    expect(core.errors.join(' ')).toContain('reserved core module');

    const unknown = validateWorkbenchExtensionManifest(
      validManifest({ surprise: true })
    );
    expect(unknown.ok).toBe(false);
    expect(unknown.errors.join(' ')).toContain('unknown field');

    const badUrl = validateWorkbenchExtensionManifest(
      validManifest({
        workbench: {
          group: 'modules',
          nav: { labelKey: 'x' },
          ui: { mode: 'iframe', entry: 'javascript:alert(1)', apiVersion: 1 },
        },
      })
    );
    expect(badUrl.ok).toBe(false);
    expect(badUrl.errors.join(' ')).toContain('invalid URL');

    const trusted = validateWorkbenchExtensionManifest(
      validManifest({
        integrity: {},
        workbench: {
          group: 'modules',
          nav: { labelKey: 'x' },
          ui: { mode: 'trusted', apiVersion: 1 },
        },
      })
    );
    expect(trusted.ok).toBe(false);
    expect(trusted.errors.join(' ')).toContain('trusted requires');
  });
});

describe('WorkbenchExtensionHost 生命周期（T8）', () => {
  it('install → grant → enable → load → unload 全链路与清理钩子', async () => {
    const events: string[] = [];
    const host = new WorkbenchExtensionHost({
      onLoad: (m) => {
        events.push(`load:${m.id}`);
      },
      onUnload: (m) => {
        events.push(`unload:${m.id}`);
      },
    });
    const installed = host.install(validManifest());
    expect(installed.ok).toBe(true);
    expect(host.getState('third-party.crm')).toBe('installed');

    // fail-closed：未授权不得 enable
    const blocked = host.enable('third-party.crm');
    expect(blocked.ok).toBe(false);
    expect(blocked.errors?.join(' ')).toContain('missing grants');
    expect(host.getState('third-party.crm')).toBe('installed');

    // 未声明的 grant 拒绝
    const undeclared = host.grant('third-party.crm', ['filesystem:root']);
    expect(undeclared.ok).toBe(false);

    expect(
      host.grant('third-party.crm', [
        'tools',
        'workbench.ui',
        'mcp.client',
        'network:crm.example.com',
      ]).ok
    ).toBe(true);
    expect(host.enable('third-party.crm').ok).toBe(true);
    expect((await host.load('third-party.crm')).ok).toBe(true);
    expect(host.getState('third-party.crm')).toBe('loaded');
    expect(host.listLoaded().map((m) => m.id)).toEqual(['third-party.crm']);
    expect(events).toEqual(['load:third-party.crm']);

    expect(await host.unload('third-party.crm')).toBe(true);
    expect(events).toEqual(['load:third-party.crm', 'unload:third-party.crm']);
    expect(host.getState('third-party.crm')).toBeUndefined();
    expect(host.listLoaded()).toEqual([]);
    expect(host.audit.some((e) => e.action === 'unload')).toBe(true);
  });
});

describe('HostBridge RPC 协议（T8）', () => {
  it('版本不匹配 / 非允许 origin 返回结构化错误；允许调用成功', async () => {
    const impl = {
      listTools: async () => [{ name: 'crm_search' }],
      callTool: async ({ name }: { name: string }) => ({ name }),
    };
    const base = {
      kind: 'liri-host-bridge-request' as const,
      id: '1',
      method: 'listTools' as const,
    };
    const mismatch = await handleHostBridgeMessage(
      { ...base, version: HOST_BRIDGE_API_VERSION + 1 },
      impl,
      { allowedOrigin: 'https://plugin-host.example', origin: 'https://plugin-host.example' }
    );
    expect(mismatch.ok).toBe(false);
    expect(mismatch.error?.code).toBe('version_mismatch');

    const forbidden = await handleHostBridgeMessage(
      { ...base, version: HOST_BRIDGE_API_VERSION },
      impl,
      { allowedOrigin: 'https://plugin-host.example', origin: 'https://evil.example' }
    );
    expect(forbidden.ok).toBe(false);
    expect(forbidden.error?.code).toBe('forbidden');

    const ok = await handleHostBridgeMessage(
      { ...base, version: HOST_BRIDGE_API_VERSION },
      impl,
      { allowedOrigin: 'https://plugin-host.example', origin: 'https://plugin-host.example' }
    );
    expect(ok.ok).toBe(true);
    expect(ok.result).toEqual([{ name: 'crm_search' }]);
  });
});
