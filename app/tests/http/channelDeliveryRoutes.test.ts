// MIT License
// Copyright (c) 2026 190615273@qq.com

/**
 * 出站监视 P2：投递轨迹 / 死信查询面（2026-12-09）
 *
 * 覆盖：
 * - `GET /v1/channels/deliveries/trace/history`：过滤、分页字段、非法参数 400；
 * - `GET /v1/channels/deliveries/deadletters`：失败死信可查、非法时间 400；
 * - 路由接线（`dispatchChannelSurfaceRoutes` 两路径均命中，不被 `/v1/channels/(.+)` 通配抢走）。
 */
import { afterAll, describe, expect, it } from 'bun:test';
import type http from 'http';
import { Readable } from 'stream';
import {
  handleChannelDeliveryTraceHistory,
  handleChannelDeliveryDeadLetters,
  handleChannelDeliveryStats,
  handleChannelDeliveryReplay,
} from '../../src/infrastructure/http/handlers/channel-delivery-handlers';
import { dispatchChannelSurfaceRoutes } from '../../src/infrastructure/http/handlers/routes/channel-surface-routes';
import type { RouteDispatchArgs } from '../../src/infrastructure/http/handlers/routes/route-dispatch-types';
import {
  getDeliveryTraceStore,
  resetDeliveryTraceStoreForTest,
  channelRegistry,
  type ChannelInterface,
} from '@modules/channels';

let seq = 0;
function uniqueChannel(prefix: string): string {
  seq += 1;
  return `${prefix}-${Date.now()}-${seq}`;
}

function makeReq(url: string): http.IncomingMessage {
  const req = new Readable({ read() {} }) as unknown as http.IncomingMessage & {
    headers: Record<string, string>;
    url: string;
  };
  req.headers = { host: 'localhost' };
  req.url = url;
  req.push(null);
  return req;
}

function createRes(): {
  res: http.ServerResponse;
  body: string;
  status: number;
} {
  const out = { body: '', status: 0 };
  const res = {
    writeHead: (code: number) => {
      out.status = code;
    },
    end: (chunk?: string) => {
      out.body = chunk ?? '';
    },
  } as unknown as http.ServerResponse;
  return {
    res,
    get body() {
      return out.body;
    },
    get status() {
      return out.status;
    },
  };
}

async function call(
  handler: (
    req: http.IncomingMessage,
    res: http.ServerResponse
  ) => Promise<void>,
  url: string
): Promise<{ status: number; body: Record<string, unknown> }> {
  const created = createRes();
  await handler(makeReq(url), created.res);
  return { status: created.status, body: JSON.parse(created.body) };
}

afterAll(() => {
  resetDeliveryTraceStoreForTest();
});

describe('出站轨迹 / 死信查询面', () => {
  it('轨迹历史：按 channel + status 过滤，返回分页字段', async () => {
    const channel = uniqueChannel('http-trace');
    const store = getDeliveryTraceStore();
    await store.record({
      channel,
      chatId: 'room-1',
      format: 'text',
      actualFormat: 'text',
      status: 'success',
      durationMs: 8,
      startedAtMs: Date.now() - 2_000,
    });
    await store.record({
      channel,
      chatId: 'room-2',
      format: 'text',
      actualFormat: 'none',
      status: 'failed',
      error: 'send failed',
      durationMs: 9,
      startedAtMs: Date.now() - 1_000,
      contentPreview: 'hello',
    });

    const all = await call(
      handleChannelDeliveryTraceHistory,
      `/v1/channels/deliveries/trace/history?channel=${channel}&limit=10`
    );
    expect(all.status).toBe(200);
    expect(all.body.total).toBe(2);
    expect((all.body.traces as unknown[]).length).toBe(2);

    const failed = await call(
      handleChannelDeliveryTraceHistory,
      `/v1/channels/deliveries/trace/history?channel=${channel}&status=failed`
    );
    expect(failed.status).toBe(200);
    expect(failed.body.total).toBe(1);
    const trace = (failed.body.traces as Array<Record<string, unknown>>)[0];
    expect(trace.chatId).toBe('room-2');
    expect(trace.error).toBe('send failed');
  });

  it('轨迹历史：非法 status / 时间 ⇒ 400（不静默忽略）', async () => {
    const badStatus = await call(
      handleChannelDeliveryTraceHistory,
      '/v1/channels/deliveries/trace/history?status=bogus'
    );
    expect(badStatus.status).toBe(400);

    const badTime = await call(
      handleChannelDeliveryTraceHistory,
      '/v1/channels/deliveries/trace/history?from=abc'
    );
    expect(badTime.status).toBe(400);
  });

  it('死信列表：失败投递可查，含 error 与目标', async () => {
    const channel = uniqueChannel('http-dead');
    await getDeliveryTraceStore().record({
      channel,
      chatId: 'room-dead',
      ownerKey: 'tenant-1',
      format: 'text',
      actualFormat: 'none',
      status: 'failed',
      error: 'channel down',
      durationMs: 5,
      startedAtMs: Date.now(),
      contentPreview: 'payload',
    });

    const result = await call(
      handleChannelDeliveryDeadLetters,
      `/v1/channels/deliveries/deadletters?channel=${channel}`
    );
    expect(result.status).toBe(200);
    expect(result.body.total).toBe(1);
    const dead = (result.body.deadLetters as Array<Record<string, unknown>>)[0];
    expect(dead.channel).toBe(channel);
    expect(dead.target).toBe('room-dead');
    expect(dead.ownerKey).toBe('tenant-1');
    expect(dead.error).toBe('channel down');
    // 无内容快照 ⇒ 不可重投（历史死信）
    expect(dead.replayable).toBe(false);
    expect(dead.replayBlockedReason).toBe('no_payload');
  });

  it('死信列表：非法时间 ⇒ 400', async () => {
    const result = await call(
      handleChannelDeliveryDeadLetters,
      '/v1/channels/deliveries/deadletters?to=-1'
    );
    expect(result.status).toBe(400);
  });

  it('统计：按渠道聚合失败率、耗时与死信量', async () => {
    const channel = uniqueChannel('http-stats');
    const store = getDeliveryTraceStore();
    await store.record({
      channel,
      format: 'text',
      actualFormat: 'text',
      status: 'success',
      durationMs: 10,
      startedAtMs: Date.now() - 3_000,
    });
    await store.record({
      channel,
      format: 'text',
      actualFormat: 'none',
      status: 'failed',
      error: 'boom',
      durationMs: 30,
      startedAtMs: Date.now() - 2_000,
    });

    const result = await call(
      handleChannelDeliveryStats,
      `/v1/channels/deliveries/stats?channel=${channel}`
    );
    expect(result.status).toBe(200);
    expect(result.body.total).toBe(2);
    expect(result.body.failed).toBe(1);
    expect(result.body.deadLetters).toBe(1);
    const item = (result.body.channels as Array<Record<string, unknown>>)[0];
    expect(item.channel).toBe(channel);
    expect(item.failureRate).toBeCloseTo(0.5, 5);
    expect(item.avgDurationMs).toBe(20);
  });

  it('统计：非法时间 ⇒ 400', async () => {
    const result = await call(
      handleChannelDeliveryStats,
      '/v1/channels/deliveries/stats?from=abc'
    );
    expect(result.status).toBe(400);
  });

  it('重投：不存在 ⇒ 404；无快照 ⇒ 409', async () => {
    const missing = createRes();
    await handleChannelDeliveryReplay(
      makeReq('/v1/channels/deliveries/deadletters/missing/replay'),
      missing.res,
      'missing-delivery-id'
    );
    expect(missing.status).toBe(404);

    const channel = uniqueChannel('http-replay-no-payload');
    const deliveryId = `http-replay-${Date.now()}`;
    await getDeliveryTraceStore().record({
      deliveryId,
      channel,
      chatId: 'room',
      format: 'text',
      actualFormat: 'none',
      status: 'failed',
      error: 'boom',
      durationMs: 1,
      startedAtMs: Date.now(),
    });

    const created = createRes();
    await handleChannelDeliveryReplay(
      makeReq(`/v1/channels/deliveries/deadletters/${deliveryId}/replay`),
      created.res,
      deliveryId
    );
    expect(created.status).toBe(409);
    expect(
      (JSON.parse(created.body) as { error: { code: string } }).error.code
    ).toBe('no_payload');
  });

  it('重投成功：POST 命中已注册通道并返回 replayedAt', async () => {
    const channel = uniqueChannel('http-replay-ok');
    const sent: Array<[string, string]> = [];
    channelRegistry.register({
      name: channel,
      type: channel,
      enabled: true,
      connected: true,
      connect: async () => true,
      disconnect: async () => {},
      sendMessage: async () => true,
      getStatus: () => ({}),
      plugin: {
        outbound: {
          sendText: async (target: string, content: string) => {
            sent.push([target, content]);
            return true;
          },
        },
      },
    } as unknown as ChannelInterface);

    try {
      const deliveryId = `http-replay-ok-${Date.now()}`;
      await getDeliveryTraceStore().record({
        deliveryId,
        channel,
        chatId: 'room-ok',
        format: 'text',
        actualFormat: 'none',
        status: 'failed',
        error: 'boom',
        durationMs: 1,
        startedAtMs: Date.now(),
        payload: { format: 'text', content: 'hello replay' },
      });

      const created = createRes();
      await handleChannelDeliveryReplay(
        makeReq(`/v1/channels/deliveries/deadletters/${deliveryId}/replay`),
        created.res,
        deliveryId
      );
      expect(created.status).toBe(200);
      expect((JSON.parse(created.body) as { success: boolean }).success).toBe(
        true
      );
      expect(sent).toEqual([['room-ok', 'hello replay']]);
    } finally {
      channelRegistry.unregister(channel);
    }
  });

  it('路由接线：两条精确路径均命中（不被通道通配抢走）', async () => {
    const channel = uniqueChannel('http-route');
    await getDeliveryTraceStore().record({
      channel,
      format: 'text',
      actualFormat: 'text',
      status: 'success',
      durationMs: 1,
      startedAtMs: Date.now(),
    });

    const makeArgs = (url: string): RouteDispatchArgs => {
      const created = createRes();
      return {
        req: makeReq(url),
        res: created.res,
        method: 'GET',
        url,
        handlerCtx: {} as RouteDispatchArgs['handlerCtx'],
        broadcastEvent: () => undefined,
      };
    };

    const historyArgs = makeArgs(
      `/v1/channels/deliveries/trace/history?channel=${channel}`
    );
    expect(await dispatchChannelSurfaceRoutes(historyArgs)).toBe(true);

    const deadArgs = makeArgs(
      `/v1/channels/deliveries/deadletters?channel=${channel}`
    );
    expect(await dispatchChannelSurfaceRoutes(deadArgs)).toBe(true);

    const statsArgs = makeArgs(
      `/v1/channels/deliveries/stats?channel=${channel}`
    );
    expect(await dispatchChannelSurfaceRoutes(statsArgs)).toBe(true);

    const replayArgs: RouteDispatchArgs = {
      ...makeArgs(
        `/v1/channels/deliveries/deadletters/missing-delivery/replay`
      ),
      method: 'POST',
    };
    expect(await dispatchChannelSurfaceRoutes(replayArgs)).toBe(true);
  });
});
