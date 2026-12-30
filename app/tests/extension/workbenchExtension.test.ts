/**
 * T8：Workbench manifest 校验 + WorkbenchExtensionHost 生命周期（fail-closed）。
 */
import { describe, expect, it } from 'bun:test';

import {
  HOST_BRIDGE_API_VERSION,
  canonicalizeWorkbenchManifest,
  handleHostBridgeMessage,
  mintHostBridgeToken,
  resolveLocalizedText,
  validateWorkbenchExtensionManifest,
} from '@openliri/workbench-sdk';
import { WorkbenchExtensionHost } from '../../src/extension/WorkbenchExtensionHost';

function validManifest(overrides: Record<string, unknown> = {}) {
  return {
    manifestVersion: 1,
    id: 'third-party.crm',
    name: 'CRM',
    version: '1.0.0',
    moduleId: 'ext.third-party.crm',
    workbench: {
      group: 'modules',
      nav: {
        label: { default: 'CRM', zh: '客户管理', en: 'CRM' },
        description: { default: 'Manage CRM records', zh: '客户与商机管理' },
        icon: 'crm',
        order: 500,
      },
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
  it('接受规格示例 manifest（manifestVersion/本地化 label/ext moduleId）', () => {
    const result = validateWorkbenchExtensionManifest(validManifest());
    expect(result.ok).toBe(true);
    expect(result.manifest?.id).toBe('third-party.crm');
    expect(result.manifest?.moduleId).toBe('ext.third-party.crm');
  });

  it('规范化 manifest 字节稳定且本地化文本按 locale 回退 default', () => {
    const a = { b: 1, a: { z: 2, y: 1 } };
    const b = { a: { y: 1, z: 2 }, b: 1 };
    expect(canonicalizeWorkbenchManifest(a)).toBe(
      canonicalizeWorkbenchManifest(b)
    );
    const label = { default: 'CRM', zh: '客户管理' };
    expect(resolveLocalizedText(label, 'zh')).toBe('客户管理');
    expect(resolveLocalizedText(label, 'fr')).toBe('CRM');
  });

  it('拒绝核心控制面覆盖、未知字段、非法 URL 与未签名 trusted 模式', () => {
    const core = validateWorkbenchExtensionManifest(
      validManifest({ moduleId: 'mcp' })
    );
    expect(core.ok).toBe(false);
    expect(core.errors.join(' ')).toContain('reserved core module');

    const unnamespaced = validateWorkbenchExtensionManifest(
      validManifest({ moduleId: 'crm' })
    );
    expect(unnamespaced.ok).toBe(false);
    expect(unnamespaced.errors.join(' ')).toContain('publisher-namespaced');

    const oldVersion = validateWorkbenchExtensionManifest(
      validManifest({ manifestVersion: 99 })
    );
    expect(oldVersion.ok).toBe(false);
    expect(oldVersion.errors.join(' ')).toContain('manifestVersion');

    const badCapability = validateWorkbenchExtensionManifest(
      validManifest({ capabilities: ['tools', 'kernel.root'] })
    );
    expect(badCapability.ok).toBe(false);
    expect(badCapability.errors.join(' ')).toContain('unknown capability');

    const badPermission = validateWorkbenchExtensionManifest(
      validManifest({ permissions: ['root:all'] })
    );
    expect(badPermission.ok).toBe(false);
    expect(badPermission.errors.join(' ')).toContain('malformed permission');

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

  it('update 能力声明变更后撤销旧授权并要求重新批准；生产签名校验 fail-closed', async () => {
    const host = new WorkbenchExtensionHost(undefined, {
      requireSignature: true,
    });
    expect(host.install(validManifest()).ok).toBe(true);
    expect(
      host.grant('third-party.crm', [
        'tools',
        'workbench.ui',
        'mcp.client',
        'network:crm.example.com',
      ]).ok
    ).toBe(true);
    expect(host.enable('third-party.crm').ok).toBe(true);
    const updated = await host.update(
      validManifest({
        version: '1.1.0',
        capabilities: ['tools', 'workbench.ui', 'mcp.client', 'config'],
      })
    );
    expect(updated.ok).toBe(true);
    expect(updated.reapprovalRequired).toBe(true);
    expect(host.getState('third-party.crm')).toBe('installed');
    expect(host.enable('third-party.crm').ok).toBe(false);
    expect(host.audit.some((e) => e.action === 'reapprove')).toBe(true);

    const unsigned = validManifest();
    delete (unsigned as { integrity?: unknown }).integrity;
    const rejected = host.install(unsigned);
    expect(rejected.ok).toBe(false);
    expect(rejected.errors?.join(' ')).toContain('integrity.signature');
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
      {
        allowedOrigin: 'https://plugin-host.example',
        origin: 'https://plugin-host.example',
      }
    );
    expect(mismatch.ok).toBe(false);
    expect(mismatch.error?.code).toBe('version_mismatch');

    const forbidden = await handleHostBridgeMessage(
      { ...base, version: HOST_BRIDGE_API_VERSION },
      impl,
      {
        allowedOrigin: 'https://plugin-host.example',
        origin: 'https://evil.example',
      }
    );
    expect(forbidden.ok).toBe(false);
    expect(forbidden.error?.code).toBe('forbidden');

    const ok = await handleHostBridgeMessage(
      { ...base, version: HOST_BRIDGE_API_VERSION },
      impl,
      {
        allowedOrigin: 'https://plugin-host.example',
        origin: 'https://plugin-host.example',
      }
    );
    expect(ok.ok).toBe(true);
    expect(ok.result).toEqual([{ name: 'crm_search' }]);
  });

  it('capability token 校验 extension/session/expiry/scope', async () => {
    const impl = { callTool: async ({ name }: { name: string }) => ({ name }) };
    const base = {
      kind: 'liri-host-bridge-request' as const,
      id: '2',
      version: HOST_BRIDGE_API_VERSION,
      method: 'callTool' as const,
      params: { name: 'crm_search' },
    };
    const token = mintHostBridgeToken({
      extensionId: 'third-party.crm',
      sessionId: 's1',
      scopes: ['tools'],
      ttlMs: 1000,
      now: 1000,
    });
    const ok = await handleHostBridgeMessage(base, impl, {
      allowedOrigin: 'https://plugin-host.example',
      origin: 'https://plugin-host.example',
      token,
      requireToken: true,
      extensionId: 'third-party.crm',
      sessionId: 's1',
      now: 1500,
    });
    expect(ok.ok).toBe(true);

    const wrongScope = await handleHostBridgeMessage(
      { ...base, method: 'navigate', params: { path: '/x' } },
      impl,
      {
        allowedOrigin: 'https://plugin-host.example',
        origin: 'https://plugin-host.example',
        token,
        requireToken: true,
        extensionId: 'third-party.crm',
        sessionId: 's1',
        now: 1500,
      }
    );
    expect(wrongScope.ok).toBe(false);
    expect(wrongScope.error?.code).toBe('token_scope');

    const expired = await handleHostBridgeMessage(base, impl, {
      allowedOrigin: 'https://plugin-host.example',
      origin: 'https://plugin-host.example',
      token,
      requireToken: true,
      extensionId: 'third-party.crm',
      sessionId: 's1',
      now: 2000,
    });
    expect(expired.ok).toBe(false);
    expect(expired.error?.code).toBe('token_expired');

    const revoked = mintHostBridgeToken({
      extensionId: 'third-party.crm',
      sessionId: 's1',
      scopes: ['tools'],
      now: 1000,
    });
    revoked.revoked = true;
    const denied = await handleHostBridgeMessage(base, impl, {
      allowedOrigin: 'https://plugin-host.example',
      origin: 'https://plugin-host.example',
      token: revoked,
      requireToken: true,
      now: 1500,
    });
    expect(denied.ok).toBe(false);
    expect(denied.error?.code).toBe('token_invalid');
  });
});
