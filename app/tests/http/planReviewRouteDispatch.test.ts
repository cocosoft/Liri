/**
 * #1618：计划审阅路由分发集成测试。
 * 验证 PATCH /v1/sessions/:id/meta 路由分发正确命中 updateSessionMeta 处理器并透传 sessionId。
 */
import { afterEach, describe, expect, it, spyOn } from 'bun:test';
import type http from 'http';
import * as sessionHandlers from '../../src/infrastructure/http/handlers/session-handlers';
import type { HandlerCtx } from '../../src/infrastructure/http/handlers/handler-utils';
import { dispatchChatSessionRoutes } from '../../src/infrastructure/http/handlers/routes/chat-session-routes';

const spies: Array<{ mockRestore: () => void }> = [];

afterEach(() => {
  for (const s of spies.splice(0, spies.length)) s.mockRestore();
});

describe('chat-session 路由：计划审阅 meta 入口', () => {
  it('PATCH /v1/sessions/:id/meta 分发到 handleUpdateSessionMeta 并透传 sessionId', async () => {
    const handlerSpy = spyOn(
      sessionHandlers,
      'handleUpdateSessionMeta'
    ).mockImplementation(async () => {});
    spies.push(handlerSpy as unknown as { mockRestore: () => void });

    const req = {
      url: '/v1/sessions/s-plan/meta',
      method: 'PATCH',
      headers: {},
    } as unknown as http.IncomingMessage;
    const res = {} as http.ServerResponse;
    const ctx = {} as HandlerCtx;

    const matched = await dispatchChatSessionRoutes(
      req,
      res,
      '/v1/sessions/s-plan/meta',
      () => {},
      ctx
    );

    expect(matched).toBe(true);
    expect(handlerSpy.mock.calls).toHaveLength(1);
    expect(handlerSpy.mock.calls[0]![0]).toBe(ctx);
    expect(handlerSpy.mock.calls[0]![1]).toBe(req);
    expect(handlerSpy.mock.calls[0]![2]).toBe(res);
    expect(handlerSpy.mock.calls[0]![3]).toBe('s-plan');
  });

  it('非 meta 的会话路径不误命中 updateSessionMeta（负向对照）', async () => {
    const handlerSpy = spyOn(
      sessionHandlers,
      'handleUpdateSessionMeta'
    ).mockImplementation(async () => {});
    spies.push(handlerSpy as unknown as { mockRestore: () => void });

    const req = {
      url: '/v1/sessions/s-plan/unknown',
      method: 'PATCH',
      headers: {},
    } as unknown as http.IncomingMessage;
    const res = {} as http.ServerResponse;
    const matched = await dispatchChatSessionRoutes(
      req,
      res,
      '/v1/sessions/s-plan/unknown',
      () => {},
      {} as HandlerCtx
    );
    expect(matched).toBe(false);
    expect(handlerSpy.mock.calls).toHaveLength(0);
  });
});
