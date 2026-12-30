/**
 * W1：HostBridge 体验桥梁（theme / hotkey / composer / storage / deep-link / notification）。
 */
import { describe, expect, it } from 'bun:test';

import {
  HOST_BRIDGE_API_VERSION,
  handleHostBridgeMessage,
  mintHostBridgeToken,
  validateWorkbenchExtensionManifest,
} from '@openliri/workbench-sdk';

const ORIGIN = 'https://plugin-host.example';

function request(method: string, params?: Record<string, unknown>) {
  return {
    kind: 'liri-host-bridge-request' as const,
    version: HOST_BRIDGE_API_VERSION,
    id: `req-${method}`,
    method,
    ...(params ? { params } : {}),
  };
}

function token(scopes: string[]) {
  return mintHostBridgeToken({
    extensionId: 'third-party.crm',
    sessionId: 's1',
    scopes,
  });
}

describe('HostBridge W1 体验桥梁', () => {
  it('manifest 闭合能力词汇表接受 composer / storage，仍拒绝未知能力', () => {
    const base = {
      manifestVersion: 1,
      id: 'third-party.crm',
      name: 'CRM',
      version: '1.0.0',
      moduleId: 'ext.third-party.crm',
      workbench: {
        group: 'modules',
        nav: { label: { default: 'CRM' } },
        ui: {
          mode: 'iframe',
          entry: 'https://plugin-host.example/index.html',
          apiVersion: 1,
        },
      },
      capabilities: ['workbench.ui', 'composer', 'storage'],
      permissions: ['network:crm.example.com'],
    };
    expect(validateWorkbenchExtensionManifest(base).ok).toBe(true);
    const bad = validateWorkbenchExtensionManifest({
      ...base,
      capabilities: ['workbench.ui', 'kernel.root'],
    });
    expect(bad.ok).toBe(false);
    expect(bad.errors.join(' ')).toContain('unknown capability');
  });

  it('theme/hotkey/notification/deep-link 走 workbench.ui scope 并转发宿主实现', async () => {
    const calls: string[] = [];
    const impl = {
      getTheme: () => ({ mode: 'dark', colors: { '--color-bg': '#000' } }),
      registerHotkey: (params: { accelerator: string; id?: string }) => {
        calls.push(`hotkey:${params.accelerator}`);
        return { ok: true };
      },
      openInExtension: (params: {
        extensionId: string;
        payload?: Record<string, unknown>;
      }) => {
        calls.push(`open:${params.extensionId}`);
        return { opened: true };
      },
      showNotification: (params: { title: string; message: string }) => {
        calls.push(`notify:${params.title}`);
        return { shown: true };
      },
    };
    const opts = {
      allowedOrigin: ORIGIN,
      origin: ORIGIN,
      requireToken: true,
      extensionId: 'third-party.crm',
      sessionId: 's1',
      token: token(['workbench.ui']),
    };

    const theme = await handleHostBridgeMessage(
      request('theme.get'),
      impl,
      opts
    );
    expect(theme.ok).toBe(true);
    expect(theme.result).toEqual({
      mode: 'dark',
      colors: { '--color-bg': '#000' },
    });

    expect(
      (
        await handleHostBridgeMessage(
          request('hotkey.register', { accelerator: 'Cmd+K' }),
          impl,
          opts
        )
      ).ok
    ).toBe(true);
    expect(
      (
        await handleHostBridgeMessage(
          request('artifact.openInExtension', {
            extensionId: 'third-party.crm',
            payload: { itemId: '1' },
          }),
          impl,
          opts
        )
      ).ok
    ).toBe(true);
    expect(
      (
        await handleHostBridgeMessage(
          request('notification.show', { title: 'Done', message: 'ok' }),
          impl,
          opts
        )
      ).ok
    ).toBe(true);
    expect(calls).toEqual([
      'hotkey:Cmd+K',
      'open:third-party.crm',
      'notify:Done',
    ]);
  });

  it('composer.attachContext 只允许 composer scope 且校验载荷，不自动发送', async () => {
    let attached: Record<string, unknown> | undefined;
    const impl = {
      attachContext: (params: Record<string, unknown>) => {
        attached = params;
        return { attached: true, sent: false };
      },
    };
    const base = {
      allowedOrigin: ORIGIN,
      origin: ORIGIN,
      requireToken: true,
      extensionId: 'third-party.crm',
      sessionId: 's1',
    };
    const noScope = await handleHostBridgeMessage(
      request('composer.attachContext', { type: 'text', content: 'hello' }),
      impl,
      { ...base, token: token(['workbench.ui']) }
    );
    expect(noScope.ok).toBe(false);
    expect(noScope.error?.code).toBe('token_scope');

    const ok = await handleHostBridgeMessage(
      request('composer.attachContext', {
        type: 'text',
        title: 'Quote',
        content: 'hello',
      }),
      impl,
      { ...base, token: token(['composer']) }
    );
    expect(ok.ok).toBe(true);
    expect(ok.result).toEqual({ attached: true, sent: false });
    expect(attached).toMatchObject({ type: 'text', content: 'hello' });

    const bad = await handleHostBridgeMessage(
      request('composer.attachContext', { type: 'text' }),
      impl,
      { ...base, token: token(['composer']) }
    );
    expect(bad.ok).toBe(false);
    expect(bad.error?.code).toBe('invalid_request');
  });

  it('storage.* 绑定 storage scope，拒绝路径穿越 key', async () => {
    const store = new Map<string, unknown>();
    const impl = {
      getStorage: (params: { key: string }) => store.get(params.key) ?? null,
      setStorage: (params: { key: string; value: unknown }) => {
        store.set(params.key, params.value);
        return true;
      },
      deleteStorage: (params: { key: string }) => store.delete(params.key),
      listStorage: () => [...store.keys()],
    };
    const base = {
      allowedOrigin: ORIGIN,
      origin: ORIGIN,
      requireToken: true,
      extensionId: 'third-party.crm',
      sessionId: 's1',
      token: token(['storage']),
    };
    expect(
      (
        await handleHostBridgeMessage(
          request('storage.set', { key: 'draft', value: { a: 1 } }),
          impl,
          base
        )
      ).ok
    ).toBe(true);
    const got = await handleHostBridgeMessage(
      request('storage.get', { key: 'draft' }),
      impl,
      base
    );
    expect(got.result).toEqual({ a: 1 });
    const listed = await handleHostBridgeMessage(
      request('storage.list'),
      impl,
      base
    );
    expect(listed.result).toEqual(['draft']);
    expect(
      (
        await handleHostBridgeMessage(
          request('storage.delete', { key: 'draft' }),
          impl,
          base
        )
      ).ok
    ).toBe(true);

    const escape = await handleHostBridgeMessage(
      request('storage.get', { key: '../escape' }),
      impl,
      base
    );
    expect(escape.ok).toBe(false);
    expect(escape.error?.code).toBe('invalid_request');
  });
});
