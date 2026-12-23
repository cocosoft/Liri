/**
 * 阶段 P2/P3：旧执行链 ScopedStreamAppend → 新内核运行时写入适配测试。
 */
import { afterEach, describe, expect, spyOn, test } from 'bun:test';
import { mkdtempSync, rmSync } from 'fs';
import { tmpdir } from 'os';
import { join } from 'path';
import { JsonlSessionPersistence } from '@modules/session/kernel/JsonlSessionPersistence';
import { KernelSessionRuntime } from '@modules/session/kernel/KernelSessionRuntime';
import {
  DEFAULT_SESSION_CANARY_POLICY,
  SessionCanaryPolicyStore,
} from '@modules/session/kernel/SessionCanaryPolicy';
import { createKernelStreamAppend } from '../../src/chat/manager/kernelStreamAppend';
import {
  __resetSessionExecutionScopeForTests,
  activateExecutionScope,
  advanceSessionEpoch,
  createExecutionScope,
} from '../../src/chat/manager/sessionExecutionScope';
import type { LiriEvent } from '@modules/session/types/events';

const roots: string[] = [];
function newRoot(): string {
  const dir = mkdtempSync(join(tmpdir(), 'kernel-stream-append-'));
  roots.push(dir);
  return dir;
}
afterEach(() => {
  __resetSessionExecutionScopeForTests();
  while (roots.length > 0) {
    const dir = roots.pop()!;
    try {
      rmSync(dir, { recursive: true, force: true });
    } catch {
      // @ignore-catch — 临时目录清理失败不影响断言
    }
  }
});

function ev(
  seq: number,
  type: LiriEvent['type'],
  data: Record<string, unknown>,
  sessionId = 's-new'
): LiriEvent {
  return {
    type,
    seq,
    time: 1700000000000 + seq,
    sessionId,
    data,
    schemaVersion: 1,
  } as LiriEvent;
}

async function setup() {
  const root = newRoot();
  const port = new JsonlSessionPersistence(join(root, 'kernel'));
  const store = new SessionCanaryPolicyStore(join(root, 'canary.json'));
  await store.save({ ...DEFAULT_SESSION_CANARY_POLICY, mode: 'all' });
  const runtime = new KernelSessionRuntime({
    port,
    store,
    legacyFilePathForSession: (id) => join(root, 'legacy', `${id}.jsonl`),
  });
  return { root, port, store, runtime };
}

describe('旧执行链写入新内核适配（P2/P3）', () => {
  test('作用域有效 append 成功；推进 epoch 后旧作用域被拒且不落盘', async () => {
    const { runtime } = await setup();
    const scope = createExecutionScope('s-new', 1);
    activateExecutionScope(scope);
    const append = createKernelStreamAppend(runtime, {
      routeOptions: { isNewSession: true },
    });

    const r1 = await append('s-new', ev(0, 'turn/start', { turn: 1 }));
    expect(r1).toEqual({ ok: true, tailSeq: 1 });

    advanceSessionEpoch('s-new');
    const r2 = await append(
      's-new',
      ev(0, 'turn/end', { turn: 1, finishReason: 'stop' })
    );
    expect(r2).toEqual({
      ok: false,
      reason: 'STALE_EXECUTION_COMMIT',
      tailSeq: 0,
    });
    const events = await runtime.readAllEvents('s-new');
    expect(events.map((e) => e.type)).toEqual(['turn/start']);
    await runtime.close();
  });

  test('执行代次校验优先于缓存/旧事件映射；显式 executionScope 生效', async () => {
    const { runtime } = await setup();
    const stale = createExecutionScope('s-explicit', 1);
    advanceSessionEpoch('s-explicit');
    const append = createKernelStreamAppend(runtime, {
      routeOptions: { isNewSession: true },
    });
    const r = await append('s-explicit', ev(0, 'turn/start', { turn: 1 }), {
      executionScope: stale,
    });
    expect(r.ok).toBe(false);
    expect(r.reason).toBe('STALE_EXECUTION_COMMIT');
    await expect(runtime.readAllEvents('s-explicit')).rejects.toThrow();
    await runtime.close();
  });

  test('显式 isNewSession 透传到路由：new-sessions 模式新会话可走内核，未标记会话回退旧源', async () => {
    const { runtime, store } = await setup();
    await store.save({
      ...DEFAULT_SESSION_CANARY_POLICY,
      mode: 'new-sessions',
    });
    const append = createKernelStreamAppend(runtime, {
      routeOptions: { isNewSession: false },
    });
    const scope = createExecutionScope('s-fresh', 1);
    activateExecutionScope(scope);
    const ok = await append(
      's-fresh',
      ev(0, 'turn/start', { turn: 1 }, 's-fresh'),
      { executionScope: scope, isNewSession: true }
    );
    expect(ok).toEqual({ ok: true, tailSeq: 1 });
    expect((await runtime.readAllEvents('s-fresh')).length).toBe(1);

    const legacy = await append(
      's-existing-no-shadow',
      ev(0, 'turn/start', { turn: 1 }, 's-existing-no-shadow'),
      { isNewSession: false }
    );
    expect(legacy).toEqual({
      ok: false,
      reason: 'FACT_SOURCE_LEGACY',
      tailSeq: 0,
    });
    await expect(
      runtime.readAllEvents('s-existing-no-shadow')
    ).rejects.toThrow();
    await runtime.close();
  });

  test('关键事件写入后执行 flush 持久化屏障，普通事件不强制 flush', async () => {
    const { runtime } = await setup();
    const append = createKernelStreamAppend(runtime, {
      routeOptions: { isNewSession: true },
    });
    const flushSpy = spyOn(runtime.pool, 'flush');
    try {
      expect(
        await append('s-durable', ev(0, 'turn/start', { turn: 1 }, 's-durable'))
      ).toEqual({ ok: true, tailSeq: 1 });
      expect(flushSpy.mock.calls.length).toBe(1);

      expect(
        await append(
          's-durable',
          ev(0, 'user/message', { content: 'hi', messageId: 'u1' }, 's-durable')
        )
      ).toEqual({ ok: true, tailSeq: 2 });
      expect(flushSpy.mock.calls.length).toBe(1);

      expect(
        await append(
          's-durable',
          ev(0, 'turn/end', { turn: 1, finishReason: 'stop' }, 's-durable')
        )
      ).toEqual({ ok: true, tailSeq: 3 });
      expect(flushSpy.mock.calls.length).toBe(2);
    } finally {
      flushSpy.mockRestore();
      await runtime.close();
    }
  });

  test('关键事件 flush 失败 ⇒ fail-closed 返回 DURABILITY_BARRIER_FAILED', async () => {
    const { runtime } = await setup();
    const append = createKernelStreamAppend(runtime, {
      routeOptions: { isNewSession: true },
    });
    const flushSpy = spyOn(runtime.pool, 'flush');
    (
      flushSpy as unknown as {
        mockRejectedValueOnce: (error: Error) => void;
      }
    ).mockRejectedValueOnce(new Error('disk full'));
    try {
      const result = await append(
        's-flush-fail',
        ev(0, 'turn/start', { turn: 1 }, 's-flush-fail')
      );
      expect(result).toEqual({
        ok: false,
        reason: 'DURABILITY_BARRIER_FAILED',
        tailSeq: 0,
      });
    } finally {
      flushSpy.mockRestore();
      await runtime.close();
    }
  });

  test('策略 off ⇒ 适配器返回 FACT_SOURCE_LEGACY，不写入', async () => {
    const { runtime, store } = await setup();
    await store.save({ ...DEFAULT_SESSION_CANARY_POLICY, mode: 'off' });
    const append = createKernelStreamAppend(runtime, {
      routeOptions: { isNewSession: true },
    });
    const r = await append('s-off', ev(0, 'turn/start', { turn: 1 }));
    expect(r).toEqual({
      ok: false,
      reason: 'FACT_SOURCE_LEGACY',
      tailSeq: 0,
    });
    await expect(runtime.readAllEvents('s-off')).rejects.toThrow();
    await runtime.close();
  });
});
