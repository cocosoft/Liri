// MIT License
// Copyright (c) 2026 190615273@qq.com
//
// Permission is hereby granted, free of charge, to any person obtaining a copy
// of this software and associated documentation files (the "Software"), to deal
// in the Software without restriction, including without limitation the rights
// to use, copy, modify, merge, publish, distribute, sublicense, and/or sell
// copies of the Software, and to permit persons to whom the Software is
// furnished to do so, subject to the following conditions:
//
// The above copyright notice and this permission notice shall be included in all
// copies or substantial portions of the Software.
//
// THE SOFTWARE IS PROVIDED "AS IS", WITHOUT WARRANTY OF ANY KIND, EXPRESS OR
// IMPLIED, INCLUDING BUT NOT LIMITED TO THE WARRANTIES OF MERCHANTABILITY,
// FITNESS FOR A PARTICULAR PURPOSE AND NONINFRINGEMENT. IN NO EVENT SHALL THE
// AUTHORS OR COPYRIGHT HOLDERS BE LIABLE FOR ANY CLAIM, DAMAGES OR OTHER
// LIABILITY, WHETHER IN AN ACTION OF CONTRACT, TORT OR OTHERWISE, ARISING FROM,
// OUT OF OR IN CONNECTION WITH THE SOFTWARE OR THE USE OR OTHER DEALINGS IN THE
// SOFTWARE.

/**
 * 出站监视 P2：投递轨迹持久化 + 失败死信
 *
 * 覆盖：
 * - 终态落盘 + **跨实例**可查（模拟重启）；
 * - 失败同时落死信（同 delivery_id）、内容预览截断；
 * - 维度过滤与复合游标分页；
 * - 保留裁剪（按时间 7 天，轨迹与死信同口径）；
 * - `DeliveryRouter` 终态接线（成功/失败均落盘，失败进死信）。
 */
import { afterAll, describe, expect, it } from 'bun:test';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { existsSync, unlinkSync } from 'node:fs';
import {
  DeliveryTraceStore,
  DELIVERY_PREVIEW_MAX,
  DELIVERY_TRACE_RETENTION_MS,
  getDeliveryTraceStore,
  resetDeliveryTraceStoreForTest,
} from '@modules/channels/monitoring/DeliveryTraceStore';
import type { DeliveryTraceInput } from '@modules/channels/monitoring/DeliveryTraceStore';
import { DeliveryRouter } from '@modules/channels/DeliveryRouter';
import type { DeliveryContent } from '@modules/channels/DeliveryRouter';
import { DeliveryTarget } from '@modules/channels/DeliveryTarget';
import type {
  ChannelInterface,
  ChannelOutbound,
  ChannelRegistry,
} from '@modules/channels/registry/ChannelRegistry';

const dbPath = join(
  tmpdir(),
  `liri-delivery-trace-${Date.now()}-${Math.floor(performance.now())}.db`
);
const store = new DeliveryTraceStore(dbPath);

afterAll(() => {
  store.close();
  resetDeliveryTraceStoreForTest();
  for (const suffix of ['', '-wal', '-shm']) {
    const p = `${dbPath}${suffix}`;
    if (existsSync(p)) {
      try {
        unlinkSync(p);
      } catch {
        // @ignore-catch — 测试清理：Windows 下可能仍被占用
      }
    }
  }
});

let seq = 0;
function makeTrace(
  overrides: Partial<DeliveryTraceInput> = {}
): DeliveryTraceInput {
  const startedAtMs = Date.now();
  seq += 1;
  return {
    deliveryId: `dly-test-${startedAtMs}-${seq}`,
    channel: 'feishu',
    chatId: 'room-1',
    format: 'text',
    actualFormat: 'text',
    status: 'success',
    durationMs: 12,
    fallbackSteps: [],
    startedAtMs,
    finishedAtMs: startedAtMs + 12,
    contentPreview: 'hello',
    ...overrides,
  };
}

describe('P2 出站投递轨迹持久化', () => {
  it('终态落盘，重启（新实例）后仍可查', async () => {
    const channel = `restart-${Date.now()}`;
    const input = makeTrace({
      channel,
      chatId: 'chat-1',
      ownerKey: 'tenant-1',
      format: 'interactive',
      actualFormat: 'text',
      fallbackSteps: ['text'],
    });
    await store.record(input);

    const re = new DeliveryTraceStore(dbPath);
    const page = await re.history({ channel, limit: 10 });
    re.close();

    expect(page.total).toBe(1);
    expect(page.traces[0].deliveryId).toBe(input.deliveryId);
    expect(page.traces[0].chatId).toBe('chat-1');
    expect(page.traces[0].ownerKey).toBe('tenant-1');
    expect(page.traces[0].actualFormat).toBe('text');
    expect(page.traces[0].fallbackSteps).toEqual(['text']);
    expect(page.traces[0].status).toBe('success');
  });

  it('失败同时落死信（同 delivery_id），内容预览截断', async () => {
    const channel = `dead-${Date.now()}`;
    const input = makeTrace({
      channel,
      chatId: 'chat-dead',
      ownerKey: 'tenant-2',
      status: 'failed',
      error: 'send failed',
      contentPreview: 'x'.repeat(DELIVERY_PREVIEW_MAX + 300),
      payload: { format: 'text', content: 'full payload' },
    });
    await store.record(input);

    const dead = await store.deadLetters({ channel });
    expect(dead).toHaveLength(1);
    expect(dead[0].deliveryId).toBe(input.deliveryId);
    expect(dead[0].channel).toBe(channel);
    expect(dead[0].target).toBe('chat-dead');
    expect(dead[0].ownerKey).toBe('tenant-2');
    expect(dead[0].error).toBe('send failed');
    expect(dead[0].attempts).toBe(1);
    expect(dead[0].contentPreview).toHaveLength(DELIVERY_PREVIEW_MAX);
    // 租户实例不支持重投（即使有快照）
    expect(dead[0].replayable).toBe(false);
    expect(dead[0].replayBlockedReason).toBe('tenant_unsupported');

    const stored = await store.getPayload(input.deliveryId as string);
    expect(stored?.payload).toEqual({
      format: 'text',
      content: 'full payload',
    });
    expect(stored?.ambiguous).toBe(false);

    // 成功不产生死信
    const okChannel = `ok-${Date.now()}`;
    await store.record(makeTrace({ channel: okChannel }));
    expect(await store.deadLetters({ channel: okChannel })).toHaveLength(0);
  });

  it('重投性判定：无快照 / 不确定态 / 已重投 / 占位互斥', async () => {
    const base = Date.now() - 10_000;

    // 无快照（历史死信）
    const noPayloadChannel = `replay-nopayload-${Date.now()}`;
    const noPayload = makeTrace({
      channel: noPayloadChannel,
      status: 'failed',
      startedAtMs: base,
    });
    await store.record(noPayload);
    const noPayloadDead = await store.deadLetters({
      channel: noPayloadChannel,
    });
    expect(noPayloadDead[0].replayable).toBe(false);
    expect(noPayloadDead[0].replayBlockedReason).toBe('no_payload');

    // 不确定态（可能已送达）
    const ambiguousChannel = `replay-ambiguous-${Date.now()}`;
    const ambiguous = makeTrace({
      channel: ambiguousChannel,
      status: 'failed',
      ambiguous: true,
      payload: { format: 'text', content: 'x' },
      startedAtMs: base,
    });
    await store.record(ambiguous);
    const ambiguousDead = await store.deadLetters({
      channel: ambiguousChannel,
    });
    expect(ambiguousDead[0].replayable).toBe(false);
    expect(ambiguousDead[0].replayBlockedReason).toBe('ambiguous');

    // 正常可重投 + 占位互斥 + 已重投
    const okChannel = `replay-ok-${Date.now()}`;
    const ok = makeTrace({
      channel: okChannel,
      status: 'failed',
      payload: { format: 'text', content: 'ok payload' },
      startedAtMs: base,
    });
    await store.record(ok);
    const okId = ok.deliveryId as string;
    expect(
      (await store.deadLetters({ channel: okChannel }))[0].replayable
    ).toBe(true);

    expect(await store.claimReplay(okId, base, 'tk-1')).toBe(true);
    expect(await store.claimReplay(okId, base, 'tk-2')).toBe(false);

    // 释放后可再次抢占
    expect(await store.releaseReplay(okId, 'tk-1')).toBe(true);
    expect(await store.claimReplay(okId, base, 'tk-2')).toBe(true);
    expect(await store.completeReplay(okId, base + 1, 'tk-2')).toBe(true);

    const replayed = await store.deadLetters({ channel: okChannel });
    expect(replayed[0].replayedAtMs).toBe(base + 1);
    expect(replayed[0].replayable).toBe(false);
    expect(replayed[0].replayBlockedReason).toBe('already_replayed');
    // P1-1：带 owner_token 的新记录不得被 legacy 审计误报
    expect((await store.auditLegacyReplays()).count).toBe(0);
  });

  it('按 channel / status / 时间窗过滤', async () => {
    const channel = `filter-${Date.now()}`;
    const base = Date.now() - 60_000;
    await store.record(
      makeTrace({ channel, status: 'failed', startedAtMs: base })
    );
    await store.record(
      makeTrace({ channel, status: 'success', startedAtMs: base + 10_000 })
    );

    const all = await store.history({ channel, limit: 10 });
    expect(all.total).toBe(2);

    const failed = await store.history({
      channel,
      status: 'failed',
      limit: 10,
    });
    expect(failed.total).toBe(1);
    expect(failed.traces[0].status).toBe('failed');

    const inWindow = await store.history({
      fromMs: base + 5_000,
      toMs: base + 20_000,
      limit: 10,
    });
    expect(inWindow.total).toBe(1);
    expect(inWindow.traces[0].status).toBe('success');
  });

  it('复合游标分页：不重不漏', async () => {
    const channel = `cursor-${Date.now()}`;
    const base = Date.now() - 60_000;
    for (let i = 0; i < 4; i += 1) {
      await store.record(
        makeTrace({ channel, startedAtMs: base + i, chatId: `c-${i}` })
      );
    }

    const page1 = await store.history({ channel, limit: 2 });
    expect(page1.traces).toHaveLength(2);
    expect(page1.total).toBe(4);
    expect(page1.nextCursor).not.toBeNull();

    const page2 = await store.history({
      channel,
      limit: 2,
      cursor: page1.nextCursor ?? undefined,
    });
    expect(page2.traces).toHaveLength(2);
    const seen = new Set([
      ...page1.traces.map((t) => t.deliveryId),
      ...page2.traces.map((t) => t.deliveryId),
    ]);
    expect(seen.size).toBe(4);
    expect(page2.nextCursor).toBeNull();
  });

  it('保留裁剪：超过 7 天的轨迹与死信被删除', async () => {
    const channel = `prune-${Date.now()}`;
    const oldStartedAt = Date.now() - DELIVERY_TRACE_RETENTION_MS - 60_000;
    await store.record(
      makeTrace({
        channel,
        status: 'failed',
        error: 'old',
        startedAtMs: oldStartedAt,
        finishedAtMs: oldStartedAt + 10,
      })
    );
    await store.record(makeTrace({ channel }));

    const removed = await store.prune();
    expect(removed).toBeGreaterThanOrEqual(2);

    const page = await store.history({ channel, limit: 10 });
    expect(page.total).toBe(1);
    expect(page.traces[0].status).toBe('success');
    expect(await store.deadLetters({ channel })).toHaveLength(0);
  });

  it('统计：按渠道聚合成功/失败/失败率/耗时/最近失败/死信', async () => {
    const channel = `stats-${Date.now()}`;
    const base = Date.now() - 60_000;
    await store.record(
      makeTrace({
        channel,
        status: 'success',
        durationMs: 10,
        startedAtMs: base,
        finishedAtMs: base + 10,
      })
    );
    await store.record(
      makeTrace({
        channel,
        status: 'failed',
        error: 'e1',
        durationMs: 30,
        startedAtMs: base + 1,
        finishedAtMs: base + 31,
      })
    );
    await store.record(
      makeTrace({
        channel,
        status: 'failed',
        error: 'e2',
        durationMs: 20,
        startedAtMs: base + 2,
        finishedAtMs: base + 22,
      })
    );

    const stats = await store.stats({ channel });
    expect(stats.total).toBe(3);
    expect(stats.success).toBe(1);
    expect(stats.failed).toBe(2);
    expect(stats.deadLetters).toBe(2);
    expect(stats.channels).toHaveLength(1);

    const item = stats.channels[0];
    expect(item.channel).toBe(channel);
    expect(item.total).toBe(3);
    expect(item.failureRate).toBeCloseTo(2 / 3, 5);
    expect(item.avgDurationMs).toBe(20);
    expect(item.lastFailureAtMs).toBe(base + 31);
    expect(item.deadLetters).toBe(2);
  });
});

/** 极简假注册中心（只实现 DeliveryRouter 用到的 get / getEnabled） */
class FakeRegistry {
  constructor(private readonly channels: Map<string, ChannelInterface>) {}
  get(name: string): ChannelInterface | undefined {
    return this.channels.get(name);
  }
  getEnabled(): ChannelInterface[] {
    return [...this.channels.values()].filter((c) => c.enabled);
  }
}

function makeRouter(channels: ChannelInterface[]): DeliveryRouter {
  const map = new Map(channels.map((c) => [c.name, c]));
  return new DeliveryRouter(
    new FakeRegistry(map) as unknown as ChannelRegistry
  );
}

function fakeChannel(
  name: string,
  outbound: Partial<ChannelOutbound>
): ChannelInterface {
  return {
    name,
    type: name,
    enabled: true,
    connected: true,
    connect: async () => true,
    disconnect: async () => {},
    sendMessage: async () => true,
    getStatus: () => ({}),
    plugin: { outbound: outbound as ChannelOutbound },
  };
}

const textContent: DeliveryContent = { format: 'text', content: 'hi' };

describe('P2 DeliveryRouter 终态接线', () => {
  it('成功/失败均落盘，失败进死信', async () => {
    const okChannel = `wire-ok-${Date.now()}`;
    const badChannel = `wire-bad-${Date.now()}`;
    const router = makeRouter([
      fakeChannel(okChannel, { sendText: async () => true }),
    ]);

    const okResult = await router.deliverToTarget(
      new DeliveryTarget(okChannel, 'room'),
      textContent
    );
    expect(okResult.success).toBe(true);

    // 未注册通道 ⇒ 明确失败，也应留下轨迹与死信
    const badResult = await router.deliverToTarget(
      new DeliveryTarget(badChannel, 'room'),
      { format: 'text', content: 'x'.repeat(300) }
    );
    expect(badResult.success).toBe(false);

    // 写盘是 best-effort 的异步过程 ⇒ 轮询到落定（最多 ~1s）
    let okTraces = 0;
    let badTraces = 0;
    let deadLetters = 0;
    for (let i = 0; i < 20; i += 1) {
      const okPage = await getDeliveryTraceStore().history({
        channel: okChannel,
        limit: 10,
      });
      const badPage = await getDeliveryTraceStore().history({
        channel: badChannel,
        limit: 10,
      });
      okTraces = okPage.total;
      badTraces = badPage.total;
      deadLetters = (
        await getDeliveryTraceStore().deadLetters({ channel: badChannel })
      ).length;
      if (okTraces > 0 && badTraces > 0 && deadLetters > 0) break;
      await new Promise((r) => setTimeout(r, 50));
    }

    expect(okTraces).toBe(1);
    expect(badTraces).toBe(1);
    expect(deadLetters).toBe(1);

    const badDead = await getDeliveryTraceStore().deadLetters({
      channel: badChannel,
    });
    expect(badDead[0].error).toContain('通道未注册');
    expect(badDead[0].contentPreview).toHaveLength(DELIVERY_PREVIEW_MAX);
  });
});
