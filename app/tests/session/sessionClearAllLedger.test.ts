import { afterAll, beforeEach, describe, expect, spyOn, test } from 'bun:test';
import type http from 'http';
import * as coreAPIModule from '../../src/runtime/api/CoreAPIImpl';
import type { HandlerCtx } from '../../src/infrastructure/http/handlers/handler-utils';
import { handleClearAllSessions } from '../../src/infrastructure/http/handlers/session-handlers';

describe('清空全部会话同步项目 session ledger（Issue #1729）', () => {
  let sessions: Array<{ id: string; metadata: Record<string, unknown> }> = [];
  let remainingAfterClear: Array<{
    id: string;
    metadata: Record<string, unknown>;
  }> = [];
  let clearThrows = false;
  const detached: Array<[string, string]> = [];
  const broadcasts: string[] = [];
  const broadcastEvents: Array<{ event: string; payload: unknown }> = [];
  const coreAPIStub = {
    ensureSessionsLoaded: async () => {},
    listSessions: async () => remainingAfterClear,
    clearAllSessions: async () => {
      if (clearThrows) throw new Error('partial failure');
    },
    getWorkspaceOpsPort: async () => ({
      getProjectStore: async () => ({
        get: () => ({ id: 'proj-1' }),
        detachSession: (projectId: string, sessionId: string) => {
          detached.push([projectId, sessionId]);
          return { id: projectId };
        },
      }),
    }),
  };
  const spy = spyOn(coreAPIModule, 'getCoreAPI').mockReturnValue(
    coreAPIStub as never
  );
  afterAll(() => spy.mockRestore());
  beforeEach(() => {
    sessions = [];
    remainingAfterClear = [];
    clearThrows = false;
    detached.length = 0;
    broadcasts.length = 0;
    broadcastEvents.length = 0;
  });

  function harness(url = '/v1/sessions') {
    let status = 0;
    let payload = '';
    const ctx = {
      readRequestBody: async () => '',
      broadcastEvent: (event: string, payload?: unknown) => {
        broadcasts.push(event);
        broadcastEvents.push({ event, payload });
      },
      sendError: () => {
        status = 500;
      },
    } as unknown as HandlerCtx;
    const req = {
      method: 'DELETE',
      headers: {},
      url,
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

  test('清空 project 模块后仅 detach 已删除的 project 会话', async () => {
    // listSessions 在清空前返回目标，清空后返回剩余（用于确认已删除）
    let listCalls = 0;
    coreAPIStub.listSessions = async () => {
      listCalls++;
      return listCalls === 1 ? sessions : remainingAfterClear;
    };
    sessions = [
      { id: 'p1', metadata: { projectId: 'proj-1', moduleType: 'project' } },
      { id: 'c1', metadata: { moduleType: 'chat' } },
    ];
    remainingAfterClear = [{ id: 'c1', metadata: { moduleType: 'chat' } }];
    const h = harness('/v1/sessions?moduleType=project');
    await handleClearAllSessions(h.ctx, h.req, h.res);
    expect(h.getStatus()).toBe(200);
    expect(detached).toEqual([['proj-1', 'p1']]);
    expect(broadcasts).toContain('session:cleared');
  });

  test('#2865 清空包含临时会话：listSessions 使用 includeTemporary，session:cleared.sessionIds 含临时会话', async () => {
    const listArgs: Array<Record<string, unknown> | undefined> = [];
    let listCalls = 0;
    coreAPIStub.listSessions = async (opts?: Record<string, unknown>) => {
      listArgs.push(opts);
      listCalls++;
      return listCalls === 1
        ? [
            { id: 't1', metadata: { temporary: true, moduleType: 'chat' } },
            { id: 'n1', metadata: { moduleType: 'chat' } },
          ]
        : [];
    };
    const h = harness();
    await handleClearAllSessions(h.ctx, h.req, h.res);
    expect(h.getStatus()).toBe(200);
    expect(listArgs.length).toBeGreaterThanOrEqual(2);
    expect(listArgs.every((a) => a?.includeTemporary === true)).toBe(true);
    const cleared = broadcastEvents.find((e) => e.event === 'session:cleared');
    const clearedIds = (cleared?.payload as { sessionIds?: string[] })
      ?.sessionIds ?? [];
    expect(clearedIds).toContain('t1');
    expect(clearedIds).toContain('n1');
    expect(clearedIds).toHaveLength(2);
  });

  test('部分失败：仍存在列表中的目标不 detach', async () => {
    let listCalls = 0;
    coreAPIStub.listSessions = async () => {
      listCalls++;
      return listCalls === 1 ? sessions : remainingAfterClear;
    };
    sessions = [
      { id: 'p1', metadata: { projectId: 'proj-1', moduleType: 'project' } },
      { id: 'p2', metadata: { projectId: 'proj-1', moduleType: 'project' } },
    ];
    remainingAfterClear = [
      { id: 'p2', metadata: { projectId: 'proj-1', moduleType: 'project' } },
    ];
    clearThrows = true;
    const h = harness('/v1/sessions?moduleType=project');
    await handleClearAllSessions(h.ctx, h.req, h.res);
    // 原异常仍走 500，但已删除的 p1 仍被 detach
    expect(h.getStatus()).toBe(500);
    expect(detached).toEqual([['proj-1', 'p1']]);
  });
});
