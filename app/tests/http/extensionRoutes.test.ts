/**
 * W5/W6：官方扩展管理 HTTP 路由与 admin 门禁。
 */
import { describe, expect, it } from 'bun:test';
import type http from 'http';

import { setCoreApiAppDeps } from '../../src/runtime/api/CoreAPIImpl';
import { minimalCoreApiAppDeps } from '../helpers/coreApiAppDeps';
import { dispatchExtensionRoutes } from '../../src/infrastructure/http/handlers/routes/extension-routes';
import { requiresAdminApi } from '../../src/infrastructure/http/adminWriteRoutes';
import type { HandlerCtx } from '../../src/infrastructure/http/handlers/handler-utils';

interface FakeResponse extends http.ServerResponse {
  statusCode: number;
  payload: unknown;
}

function fakeResponse(): FakeResponse {
  const res = {
    statusCode: 0,
    payload: undefined as unknown,
    writeHead(code: number) {
      this.statusCode = code;
      return this;
    },
    end(data?: string) {
      if (typeof data === 'string' && data) {
        try {
          this.payload = JSON.parse(data);
        } catch {
          this.payload = data;
        }
      }
      return this;
    },
  };
  return res as unknown as FakeResponse;
}

function fakeRequest(method: string): http.IncomingMessage {
  return { method } as unknown as http.IncomingMessage;
}

const ctx = {} as HandlerCtx;
const broadcast = () => {};

describe('扩展管理路由 dispatchExtensionRoutes', () => {
  it('GET 目录 / POST install/approve/enable 走注入的管理门面', async () => {
    const calls: string[] = [];
    const admin = {
      listCatalog: async () => [{ id: 'openliri.wb-tts', installed: false }],
      installOfficial: async (id: string) => {
        calls.push(`install:${id}`);
        return { ok: true, id };
      },
      approve: async (id: string) => {
        calls.push(`approve:${id}`);
        return { ok: true };
      },
      enable: async (id: string) => {
        calls.push(`enable:${id}`);
        return { ok: true };
      },
      disable: async (id: string) => {
        calls.push(`disable:${id}`);
        return { ok: true };
      },
      uninstall: async () => true,
      getDiagnostics: async () => ({ extensionCount: 0 }),
    };
    setCoreApiAppDeps(
      minimalCoreApiAppDeps({
        workbenchExtensionAdmin: async () => admin,
      }) as never
    );

    const res1 = fakeResponse();
    expect(
      await dispatchExtensionRoutes(
        fakeRequest('GET'),
        res1,
        '/v1/extensions/official',
        broadcast,
        ctx
      )
    ).toBe(true);
    expect(res1.statusCode).toBe(200);
    expect(res1.payload).toEqual({
      catalog: [{ id: 'openliri.wb-tts', installed: false }],
    });

    for (const action of ['install', 'approve', 'enable', 'disable']) {
      const res = fakeResponse();
      expect(
        await dispatchExtensionRoutes(
          fakeRequest('POST'),
          res,
          `/v1/extensions/official/openliri.wb-tts/${action}`,
          broadcast,
          ctx
        )
      ).toBe(true);
      expect(res.statusCode).toBe(200);
    }
    expect(calls).toEqual([
      'install:openliri.wb-tts',
      'approve:openliri.wb-tts',
      'enable:openliri.wb-tts',
      'disable:openliri.wb-tts',
    ]);

    const diag = fakeResponse();
    expect(
      await dispatchExtensionRoutes(
        fakeRequest('GET'),
        diag,
        '/v1/extensions/diagnostics',
        broadcast,
        ctx
      )
    ).toBe(true);
    expect(diag.payload).toEqual({ diagnostics: { extensionCount: 0 } });

    const unknown = fakeResponse();
    expect(
      await dispatchExtensionRoutes(
        fakeRequest('GET'),
        unknown,
        '/v1/other',
        broadcast,
        ctx
      )
    ).toBe(false);
  });

  it('扩展写接口与诊断读取纳入 admin 门禁，官方目录只读保持开放', () => {
    expect(
      requiresAdminApi(
        'POST',
        '/v1/extensions/official/openliri.wb-tts/install'
      )
    ).toBe(true);
    expect(
      requiresAdminApi(
        'POST',
        '/v1/extensions/official/openliri.wb-tts/uninstall'
      )
    ).toBe(true);
    expect(requiresAdminApi('GET', '/v1/extensions/diagnostics')).toBe(true);
    expect(requiresAdminApi('GET', '/v1/extensions/official')).toBe(false);
  });
});
