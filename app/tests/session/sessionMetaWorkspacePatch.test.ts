import { afterAll, beforeEach, describe, expect, spyOn, test } from 'bun:test';
import type http from 'http';
import { resolve } from 'node:path';
import { tmpdir } from 'node:os';
import * as coreAPIModule from '../../src/runtime/api/CoreAPIImpl';
import type { HandlerCtx } from '../../src/infrastructure/http/handlers/handler-utils';
import { handleUpdateSessionMeta } from '../../src/infrastructure/http/handlers/session-handlers';

describe('PATCH meta workspace_path 与 metadataRevision（Issue #1062）', () => {
  const workspacePath = resolve(tmpdir());
  const calls: Array<Record<string, unknown>> = [];
  let broadcasts: Array<Record<string, unknown>> = [];
  const coreAPIStub = {
    chatManager: {
      canUseSession: async () => true,
    },
    updateSessionWorkspace: async (
      sessionId: string,
      path: string | null,
      options?: Record<string, unknown>
    ) => {
      calls.push({ fn: 'workspace', sessionId, path, options });
      return {
        ok: true,
        workspace: {
          effectiveCwd: path,
          configuredWorkspace: path,
          source: 'session',
          status: 'ok',
          isStreaming: false,
        },
      };
    },
    updateSessionMeta: async (
      sessionId: string,
      meta: Record<string, unknown>
    ) => {
      calls.push({ fn: 'meta', sessionId, meta });
    },
  };
  const spy = spyOn(coreAPIModule, 'getCoreAPI').mockReturnValue(
    coreAPIStub as never
  );
  afterAll(() => spy.mockRestore());
  beforeEach(() => {
    calls.length = 0;
    broadcasts = [];
  });

  function harness(body: Record<string, unknown>) {
    let status = 0;
    let payload = '';
    const ctx = {
      readRequestBody: async () => JSON.stringify(body),
      broadcastEvent: (event: string, data?: Record<string, unknown>) => {
        broadcasts.push({ event, data });
      },
      sendError: () => {
        status = 500;
      },
    } as unknown as HandlerCtx;
    const req = {
      method: 'PATCH',
      headers: {},
      url: '/',
    } as unknown as http.IncomingMessage;
    const res = {
      headersSent: false,
      writeHead: (code: number) => {
        status = code;
        res.headersSent = true;
      },
      end: (chunk?: string) => {
        payload = chunk ?? '';
      },
    } as unknown as http.ServerResponse & { headersSent: boolean };
    return {
      ctx,
      req,
      res,
      getStatus: () => status,
      getPayload: () => payload,
    };
  }

  test('仅 workspace_path：不执行空 updateSessionMeta，广播一次', async () => {
    const h = harness({ workspace_path: workspacePath });
    await handleUpdateSessionMeta(h.ctx, h.req, h.res, 's1');
    expect(h.getStatus()).toBe(200);
    expect(calls).toHaveLength(1);
    expect(calls[0]).toMatchObject({
      fn: 'workspace',
      path: workspacePath,
      options: { suppressMetaBroadcast: true },
    });
    expect(broadcasts).toHaveLength(1);
    expect(broadcasts[0]).toMatchObject({
      event: 'session:meta_updated',
      data: { id: 's1' },
    });
  });

  test('带 expectedMetadataRevision：透传给 workspace，且不再触发第二次写入', async () => {
    const h = harness({
      workspace_path: workspacePath,
      expectedMetadataRevision: 3,
    });
    await handleUpdateSessionMeta(h.ctx, h.req, h.res, 's1');
    expect(h.getStatus()).toBe(200);
    expect(calls).toHaveLength(1);
    expect(calls[0]).toMatchObject({
      fn: 'workspace',
      options: {
        suppressMetaBroadcast: true,
        expectedMetadataRevision: 3,
      },
    });
    expect(broadcasts).toHaveLength(1);
  });

  test('Issue #1716 空 PATCH 不写/不广播；仅 expectedMetadataRevision 校验但不广播', async () => {
    const h1 = harness({});
    await handleUpdateSessionMeta(h1.ctx, h1.req, h1.res, 's1');
    expect(h1.getStatus()).toBe(200);
    expect(calls).toHaveLength(0);
    expect(broadcasts).toHaveLength(0);

    const h2 = harness({ expectedMetadataRevision: 3 });
    await handleUpdateSessionMeta(h2.ctx, h2.req, h2.res, 's1');
    expect(h2.getStatus()).toBe(200);
    expect(calls).toHaveLength(1);
    expect(calls[0]).toMatchObject({
      fn: 'meta',
      meta: { expectedMetadataRevision: 3 },
    });
    expect(broadcasts).toHaveLength(0);
  });

  test('workspace_path + 其它字段：第二次写入使用递增后的 expectedRevision，广播一次', async () => {
    const h = harness({
      workspace_path: workspacePath,
      pinned: true,
      expectedMetadataRevision: 3,
    });
    await handleUpdateSessionMeta(h.ctx, h.req, h.res, 's1');
    expect(h.getStatus()).toBe(200);
    expect(calls.map((c) => c['fn'])).toEqual(['workspace', 'meta']);
    expect(calls[1]).toMatchObject({
      fn: 'meta',
      meta: {
        pinned: true,
        expectedMetadataRevision: 4,
      },
    });
    expect(broadcasts).toHaveLength(1);
  });
});
