/**
 * W5/W6：官方扩展管理 HTTP 路由与 admin 门禁。
 */
import { describe, expect, it } from 'bun:test';
import type http from 'http';

import {
  getCoreAPI,
  setCoreApiAppDeps,
} from '../../src/runtime/api/CoreAPIImpl';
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
      updateOfficial: async (id: string) => {
        calls.push(`update:${id}`);
        return { ok: true, id, rollbackAvailable: false };
      },
      rollbackOfficial: async (id: string) => {
        calls.push(`rollback:${id}`);
        return { ok: true };
      },
      installFromSource: async (source: string) => {
        calls.push(`source:${source}`);
        return { ok: true, id: 'openliri.wb-tts' };
      },
      inspectExtensionSource: async (source: string) => ({
        ok: true as const,
        id: 'openliri.wb-tts',
        name: '语音合成',
        version: '1.0.0',
        moduleId: 'ext.openliri.wb-tts',
        capabilities: ['workbench.ui'],
        permissions: [],
        publisher: 'openliri',
        signature: 'present' as const,
        source: source.trim(),
      }),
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
      readOfficialUiAsset: async () => ({
        ok: true as const,
        text: '<html/>',
        contentType: 'text/html; charset=utf-8',
      }),
      getExtensionStorage: async () => 'dark',
      setExtensionStorage: async () => {},
      deleteExtensionStorage: async () => true,
      listExtensionStorage: async () => ['theme'],
      buildFeedbackPreview: async (input: { events: unknown[] }) => ({
        json: JSON.stringify({ eventCount: input.events.length }),
        hit: false,
        eventCount: input.events.length,
      }),
      saveExtensionFeedback: async (input: { events: unknown[] }) => ({
        id: 'ef_test',
        savedAt: '2026-12-31T00:00:00.000Z',
        path: '/tmp/ef_test.json',
        eventCount: input.events.length,
        hit: false,
      }),
      listExtensionFeedback: async () => [
        { id: 'ef_test', size: 12, modifiedAt: '2026-12-31T00:00:00.000Z' },
      ],
      readExtensionFeedback: async (id: string) =>
        id === 'ef_test' ? { id, json: '{"eventCount":1}' } : null,
      deleteExtensionFeedback: async (id: string) => id === 'ef_test',
      createFeedbackCandidate: async (id: string) =>
        id === 'ef_test'
          ? {
              ok: true as const,
              id: 'extension-feedback-ef_test',
              result: 'created' as const,
            }
          : { ok: false as const, errors: [`feedback not found: ${id}`] },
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

    for (const action of [
      'install',
      'approve',
      'enable',
      'disable',
      'update',
      'rollback',
    ]) {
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
      'update:openliri.wb-tts',
      'rollback:openliri.wb-tts',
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

    const assetRes = fakeResponse();
    expect(
      await dispatchExtensionRoutes(
        fakeRequest('GET'),
        assetRes,
        '/v1/extensions/official/openliri.wb-tts/ui/index.html',
        broadcast,
        ctx
      )
    ).toBe(true);
    expect(assetRes.statusCode).toBe(200);
    expect(assetRes.payload).toBe('<html/>');

    const storageListRes = fakeResponse();
    expect(
      await dispatchExtensionRoutes(
        fakeRequest('GET'),
        storageListRes,
        '/v1/extensions/storage/openliri.wb-tts',
        broadcast,
        ctx
      )
    ).toBe(true);
    expect(storageListRes.payload).toEqual({ keys: ['theme'] });

    const storageGetRes = fakeResponse();
    expect(
      await dispatchExtensionRoutes(
        fakeRequest('GET'),
        storageGetRes,
        '/v1/extensions/storage/openliri.wb-tts/theme',
        broadcast,
        ctx
      )
    ).toBe(true);
    expect(storageGetRes.payload).toEqual({ value: 'dark' });

    const badStorageRes = fakeResponse();
    expect(
      await dispatchExtensionRoutes(
        fakeRequest('GET'),
        badStorageRes,
        '/v1/extensions/storage/openliri.wb-tts/..%2Fescape',
        broadcast,
        ctx
      )
    ).toBe(true);
    expect(badStorageRes.statusCode).toBe(400);

    const { Readable } = await import('node:stream');
    const feedbackReq = Object.assign(
      Readable.from([
        Buffer.from(JSON.stringify({ events: [{ seq: 1 }], note: 'hi' })),
      ]),
      { method: 'POST', headers: {} }
    ) as unknown as http.IncomingMessage;
    const feedbackRes = fakeResponse();
    expect(
      await dispatchExtensionRoutes(
        feedbackReq,
        feedbackRes,
        '/v1/extensions/feedback/preview',
        broadcast,
        ctx
      )
    ).toBe(true);
    expect(feedbackRes.statusCode).toBe(200);
    expect(feedbackRes.payload).toEqual({
      feedback: {
        json: JSON.stringify({ eventCount: 1 }),
        hit: false,
        eventCount: 1,
      },
    });

    const saveReq = Object.assign(
      Readable.from([Buffer.from(JSON.stringify({ events: [{ seq: 2 }] }))]),
      { method: 'POST', headers: {} }
    ) as unknown as http.IncomingMessage;
    const saveRes = fakeResponse();
    expect(
      await dispatchExtensionRoutes(
        saveReq,
        saveRes,
        '/v1/extensions/feedback/save',
        broadcast,
        ctx
      )
    ).toBe(true);
    expect(saveRes.statusCode).toBe(200);
    expect(saveRes.payload).toEqual({
      saved: {
        id: 'ef_test',
        savedAt: '2026-12-31T00:00:00.000Z',
        path: '/tmp/ef_test.json',
        eventCount: 1,
        hit: false,
      },
    });

    const inboxListRes = fakeResponse();
    expect(
      await dispatchExtensionRoutes(
        fakeRequest('GET'),
        inboxListRes,
        '/v1/extensions/feedback',
        broadcast,
        ctx
      )
    ).toBe(true);
    expect(inboxListRes.payload).toEqual({
      items: [
        { id: 'ef_test', size: 12, modifiedAt: '2026-12-31T00:00:00.000Z' },
      ],
    });
    const inboxReadRes = fakeResponse();
    expect(
      await dispatchExtensionRoutes(
        fakeRequest('GET'),
        inboxReadRes,
        '/v1/extensions/feedback/ef_test',
        broadcast,
        ctx
      )
    ).toBe(true);
    expect(inboxReadRes.payload).toEqual({
      item: { id: 'ef_test', json: '{"eventCount":1}' },
    });
    const inboxMissingRes = fakeResponse();
    expect(
      await dispatchExtensionRoutes(
        fakeRequest('GET'),
        inboxMissingRes,
        '/v1/extensions/feedback/missing',
        broadcast,
        ctx
      )
    ).toBe(true);
    expect(inboxMissingRes.statusCode).toBe(404);
    const inboxDeleteRes = fakeResponse();
    expect(
      await dispatchExtensionRoutes(
        fakeRequest('DELETE'),
        inboxDeleteRes,
        '/v1/extensions/feedback/ef_test',
        broadcast,
        ctx
      )
    ).toBe(true);
    expect(inboxDeleteRes.payload).toEqual({ deleted: true });
    const sourceReq = Object.assign(
      Readable.from([
        Buffer.from(JSON.stringify({ source: 'file:extensions/wb-tts' })),
      ]),
      { method: 'POST', headers: {} }
    ) as unknown as http.IncomingMessage;
    const sourceRes = fakeResponse();
    expect(
      await dispatchExtensionRoutes(
        sourceReq,
        sourceRes,
        '/v1/extensions/install-source',
        broadcast,
        ctx
      )
    ).toBe(true);
    expect(sourceRes.payload).toEqual({
      result: { ok: true, id: 'openliri.wb-tts' },
    });
    const inspectReq = Object.assign(
      Readable.from([
        Buffer.from(JSON.stringify({ source: 'file:extensions/wb-tts' })),
      ]),
      { method: 'POST', headers: {} }
    ) as unknown as http.IncomingMessage;
    const inspectRes = fakeResponse();
    expect(
      await dispatchExtensionRoutes(
        inspectReq,
        inspectRes,
        '/v1/extensions/inspect-source',
        broadcast,
        ctx
      )
    ).toBe(true);
    expect(inspectRes.statusCode).toBe(200);
    expect(inspectRes.payload).toMatchObject({
      inspection: {
        ok: true,
        id: 'openliri.wb-tts',
        publisher: 'openliri',
        signature: 'present',
      },
    });
    const candidateRes = fakeResponse();
    expect(
      await dispatchExtensionRoutes(
        fakeRequest('POST'),
        candidateRes,
        '/v1/extensions/feedback/ef_test/candidate',
        broadcast,
        ctx
      )
    ).toBe(true);
    expect(candidateRes.payload).toEqual({
      candidate: {
        ok: true,
        id: 'extension-feedback-ef_test',
        result: 'created',
      },
    });

    const api = getCoreAPI();
    const originalGetSessionEvents = api.getSessionEvents;
    api.getSessionEvents = async () => ({
      events: [{ seq: 7, type: 'tool/result' }] as never,
      tailSeq: 7,
      hasEarlier: false,
      hasMore: false,
    });
    try {
      const sessionReq = Object.assign(
        Readable.from([
          Buffer.from(JSON.stringify({ sessionId: 'session-1' })),
        ]),
        { method: 'POST', headers: {} }
      ) as unknown as http.IncomingMessage;
      const sessionRes = fakeResponse();
      expect(
        await dispatchExtensionRoutes(
          sessionReq,
          sessionRes,
          '/v1/extensions/feedback/preview',
          broadcast,
          ctx
        )
      ).toBe(true);
      expect(sessionRes.statusCode).toBe(200);
      expect(sessionRes.payload).toEqual({
        feedback: {
          json: JSON.stringify({ eventCount: 1 }),
          hit: false,
          eventCount: 1,
        },
      });
    } finally {
      api.getSessionEvents = originalGetSessionEvents;
    }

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
    expect(requiresAdminApi('GET', '/v1/extensions/feedback')).toBe(true);
    expect(requiresAdminApi('GET', '/v1/extensions/feedback/ef_test')).toBe(
      true
    );
    expect(requiresAdminApi('GET', '/v1/extensions/official')).toBe(false);
  });
});
