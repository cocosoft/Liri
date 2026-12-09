// MIT License
// Copyright (c) 2026 190615273@qq.com

/**
 * 出站监视 P4：死信重投
 *
 * 覆盖：成功重投（含目标/内容还原）、已重投拒绝、发送失败释放占位后可重试、
 * 无快照 / 不确定态 / 租户实例拒绝、话题路径。
 * 使用真实 store（临时库）+ fake router ⇒ 不触网、不依赖 registry。
 */
import { afterAll, describe, expect, it } from 'bun:test';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { existsSync, unlinkSync } from 'node:fs';
import {
  DeliveryTraceStore,
  type DeliveryTraceInput,
} from '@modules/channels/monitoring/DeliveryTraceStore';
import { replayDeadLetter } from '@modules/channels/monitoring/DeliveryReplay';
import type {
  DeliveryContent,
  DeliveryResult,
  DeliveryRouter,
} from '@modules/channels';
import { DeliveryTarget } from '@modules/channels';

const dbPath = join(
  tmpdir(),
  `liri-delivery-replay-${Date.now()}-${Math.floor(performance.now())}.db`
);
const store = new DeliveryTraceStore(dbPath);

afterAll(() => {
  store.close();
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

const T0 = 1_760_000_000_000;
let seq = 0;

function makeTrace(
  overrides: Partial<DeliveryTraceInput> = {}
): DeliveryTraceInput {
  seq += 1;
  return {
    deliveryId: `replay-test-${Date.now()}-${seq}`,
    channel: 'webhook',
    chatId: 'room-1',
    format: 'text',
    actualFormat: 'none',
    status: 'failed',
    error: 'send failed',
    durationMs: 5,
    startedAtMs: T0,
    finishedAtMs: T0 + 5,
    contentPreview: 'hi',
    payload: { format: 'text', content: 'hi' },
    ...overrides,
  };
}

function okResult(): DeliveryResult {
  return {
    success: true,
    actualFormat: 'text',
    durationMs: 1,
    fallbackSteps: [],
  };
}

function failResult(error: string): DeliveryResult {
  return {
    success: false,
    actualFormat: 'none',
    error,
    durationMs: 1,
    fallbackSteps: [],
  };
}

function fakeRouter(handlers: {
  target?: (target: DeliveryTarget, content: DeliveryContent) => DeliveryResult;
  thread?: (
    platform: string,
    threadId: string,
    content: DeliveryContent
  ) => DeliveryResult;
}): DeliveryRouter {
  return {
    deliverToTarget: async (target: DeliveryTarget, content: DeliveryContent) =>
      handlers.target?.(target, content) ?? okResult(),
    deliverToThread: async (
      platform: string,
      threadId: string,
      content: DeliveryContent
    ) => handlers.thread?.(platform, threadId, content) ?? okResult(),
  } as unknown as DeliveryRouter;
}

describe('P4 死信重投', () => {
  it('成功重投：按原目标与快照内容发送；再次重投被拒绝', async () => {
    const input = makeTrace({
      chatId: 'room-replay',
      payload: { format: 'markdown', content: '**bold**' },
    });
    await store.record(input);

    const seen: Array<{ target: string; content: DeliveryContent }> = [];
    const router = fakeRouter({
      target: (target, content) => {
        seen.push({ target: target.chatId, content });
        return okResult();
      },
    });

    const outcome = await replayDeadLetter(
      input.deliveryId as string,
      router,
      store,
      () => T0 + 100
    );
    expect(outcome.ok).toBe(true);
    expect(outcome.replayedAtMs).toBe(T0 + 100);
    expect(seen).toEqual([
      {
        target: 'room-replay',
        content: { format: 'markdown', content: '**bold**' },
      },
    ]);

    const again = await replayDeadLetter(
      input.deliveryId as string,
      router,
      store
    );
    expect(again.ok).toBe(false);
    expect(again.code).toBe('already_replayed');
  });

  it('目标缺失（chatId/threadId 均为空）⇒ 硬拒绝，不调用发送', async () => {
    const input = makeTrace({
      deliveryId: `replay-no-target-${Date.now()}`,
      chatId: undefined,
    });
    await store.record(input);

    let attempted = 0;
    const router = fakeRouter({
      target: () => {
        attempted += 1;
        return okResult();
      },
      thread: () => {
        attempted += 1;
        return okResult();
      },
    });

    const outcome = await replayDeadLetter(
      input.deliveryId as string,
      router,
      store
    );
    expect(outcome.ok).toBe(false);
    expect(outcome.code).toBe('missing_target');
    expect(attempted).toBe(0);
  });

  it('发送失败：释放占位，返回 send_failed，可再次重投', async () => {
    const input = makeTrace();
    await store.record(input);

    let attempts = 0;
    const router = fakeRouter({
      target: () => {
        attempts += 1;
        return attempts === 1 ? failResult('channel down') : okResult();
      },
    });

    const first = await replayDeadLetter(
      input.deliveryId as string,
      router,
      store
    );
    expect(first.ok).toBe(false);
    expect(first.code).toBe('send_failed');
    expect(first.message).toBe('channel down');
    expect(
      await store.getReplayTime(input.deliveryId as string)
    ).toBeUndefined();

    const second = await replayDeadLetter(
      input.deliveryId as string,
      router,
      store
    );
    expect(second.ok).toBe(true);
    expect(attempts).toBe(2);
  });

  it('不确定态 / 无快照 / 租户实例：一律拒绝且不发送', async () => {
    const sent: string[] = [];
    const router = fakeRouter({
      target: (target) => {
        sent.push(target.chatId);
        return okResult();
      },
    });

    const ambiguous = makeTrace({ ambiguous: true });
    await store.record(ambiguous);
    const ambiguousOutcome = await replayDeadLetter(
      ambiguous.deliveryId as string,
      router,
      store
    );
    expect(ambiguousOutcome.code).toBe('ambiguous');

    const noPayload = makeTrace({ payload: undefined });
    await store.record(noPayload);
    const noPayloadOutcome = await replayDeadLetter(
      noPayload.deliveryId as string,
      router,
      store
    );
    expect(noPayloadOutcome.code).toBe('no_payload');

    const tenant = makeTrace({ ownerKey: 'tenant-1' });
    await store.record(tenant);
    const tenantOutcome = await replayDeadLetter(
      tenant.deliveryId as string,
      router,
      store
    );
    expect(tenantOutcome.code).toBe('tenant_unsupported');

    expect(sent).toHaveLength(0);
  });

  it('话题消息：走 deliverToThread', async () => {
    const input = makeTrace({ chatId: undefined, threadId: 'thread-1' });
    await store.record(input);

    const seen: Array<[string, string]> = [];
    const router = fakeRouter({
      thread: (platform, threadId) => {
        seen.push([platform, threadId]);
        return okResult();
      },
    });

    const outcome = await replayDeadLetter(
      input.deliveryId as string,
      router,
      store
    );
    expect(outcome.ok).toBe(true);
    expect(seen).toEqual([['webhook', 'thread-1']]);
  });

  it('死信不存在 ⇒ not_found', async () => {
    const outcome = await replayDeadLetter(
      'missing-delivery-id',
      fakeRouter({}),
      store
    );
    expect(outcome.ok).toBe(false);
    expect(outcome.code).toBe('not_found');
  });
});

describe('重投占位租约（崩溃恢复）', () => {
  it('仅 claim 未 complete：可读为未重投，租约外可重新认领', async () => {
    const id = `replay-lease-${Date.now()}`;

    expect(await store.claimReplay(id, T0, 'owner-a')).toBe(true);
    // claim 后崩溃（未 complete）⇒ 不得被当作「已重投」
    expect(await store.getReplayTime(id)).toBeUndefined();
    // 租约内：并发/重复请求被拒绝
    expect(await store.claimReplay(id, T0 + 1_000, 'owner-b')).toBe(false);
    // 租约外：可重新认领（所有权转移给 owner-b）
    expect(await store.claimReplay(id, T0 + 11 * 60_000, 'owner-b')).toBe(true);

    // 迟到的 owner-a 不得覆盖接管者
    expect(
      await store.completeReplay(id, T0 + 11 * 60_000 + 1, 'owner-a')
    ).toBe(false);
    expect(await store.getReplayTime(id)).toBeUndefined();

    expect(
      await store.completeReplay(id, T0 + 11 * 60_000 + 1, 'owner-b')
    ).toBe(true);
    expect(await store.getReplayTime(id)).toBe(T0 + 11 * 60_000 + 1);
    expect(await store.claimReplay(id, T0 + 60 * 60_000, 'owner-c')).toBe(
      false
    );
  });
});
