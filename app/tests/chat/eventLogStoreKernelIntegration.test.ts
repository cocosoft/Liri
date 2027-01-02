/**
 * 阶段 P2/P3：ChatEventLogStore 可选新内核写入接入测试。
 */
import { afterEach, describe, expect, test } from 'bun:test';
import { mkdirSync, mkdtempSync, rmSync } from 'fs';
import { tmpdir } from 'os';
import { join } from 'path';
import {
  resolveScopedDataDir,
  resolveWorktreeHash,
} from '@openliri/infra/environment';
import { JsonlSessionPersistence } from '@modules/session/kernel/JsonlSessionPersistence';
import { KernelSessionRuntime } from '@modules/session/kernel/KernelSessionRuntime';
import { ChatEventLogStore } from '../../src/chat/manager/eventLogStore';
import type { ChatEventLogStoreDeps } from '../../src/chat/manager/eventLogStore';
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
  const dir = mkdtempSync(join(tmpdir(), 'eventlog-kernel-'));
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

function deps(
  kernelAppend?: ChatEventLogStoreDeps['getKernelStreamAppend']
): ChatEventLogStoreDeps {
  return {
    getCurrentSessionId: () => null,
    isCodeContext: () => false,
    getToolCallSeqMap: () => new Map(),
    getToolCallSeqMapRebuilt: () => new Set(),
    getToolResultCallIds: () => new Set(),
    getToolCallNameMap: () => new Map(),
    ...(kernelAppend ? { getKernelStreamAppend: kernelAppend } : {}),
  };
}

function ev(
  seq: number,
  type: LiriEvent['type'],
  data: Record<string, unknown>,
  sessionId: string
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
  const runtime = new KernelSessionRuntime({
    port,
  });
  const append = createKernelStreamAppend(runtime, {
    routeOptions: { isNewSession: true },
  });
  return { root, port, runtime, append };
}

describe('ChatEventLogStore 新内核写入接入（P2/P3）', () => {
  test('内核命中：appendStreamEvent 走内核并保持执行代次语义', async () => {
    const { runtime, append } = await setup();
    const logStore = new ChatEventLogStore(deps(() => append));
    const scope = createExecutionScope('s-int', 1);
    activateExecutionScope(scope);

    const r1 = await logStore.appendStreamEvent(
      's-int',
      ev(0, 'turn/start', { turn: 1 }, 's-int')
    );
    expect(r1).toEqual({ ok: true, tailSeq: 1 });

    advanceSessionEpoch('s-int');
    const r2 = await logStore.appendStreamEvent(
      's-int',
      ev(0, 'turn/end', { turn: 1, finishReason: 'stop' }, 's-int')
    );
    expect(r2).toEqual({
      ok: false,
      reason: 'STALE_EXECUTION_COMMIT',
      tailSeq: 0,
    });
    const events = await runtime.readAllEvents('s-int');
    expect(events.map((e) => e.type)).toEqual(['turn/start']);
    await runtime.close();
  });

  test('内核不变量违规：返回 SESSION_INVARIANT_VIOLATION 且不落盘', async () => {
    const { runtime, append } = await setup();
    const logStore = new ChatEventLogStore(deps(() => append));
    const r1 = await logStore.appendStreamEvent(
      's-inv',
      ev(0, 'turn/start', { turn: 1 }, 's-inv')
    );
    expect(r1.ok).toBe(true);
    const r2 = await logStore.appendStreamEvent(
      's-inv',
      ev(0, 'turn/start', { turn: 1 }, 's-inv')
    );
    expect(r2.ok).toBe(false);
    expect(r2.reason).toBe('SESSION_INVARIANT_VIOLATION');
    expect(r2.message).toContain('TURN_OVERLAP');
    expect(r2.violation?.code).toBe('TURN_OVERLAP');
    expect((await runtime.readAllEvents('s-inv')).length).toBe(1);
    await runtime.close();
  });

  test('重复 turn/end：保持 duplicate-turn-end 幂等语义，同时保留结构化 violation', async () => {
    const { runtime, append } = await setup();
    const logStore = new ChatEventLogStore(deps(() => append));
    const sid = 's-dup-end';
    const start = await logStore.appendStreamEvent(
      sid,
      ev(0, 'turn/start', { turn: 1 }, sid)
    );
    expect(start.ok).toBe(true);
    const firstEnd = await logStore.appendStreamEvent(
      sid,
      ev(0, 'turn/end', { turn: 1, finishReason: 'stop' }, sid)
    );
    expect(firstEnd.ok).toBe(true);
    const duplicateEnd = await logStore.appendStreamEvent(
      sid,
      ev(0, 'turn/end', { turn: 1, finishReason: 'stop' }, sid)
    );
    expect(duplicateEnd.ok).toBe(false);
    expect(duplicateEnd.reason).toBe('duplicate-turn-end');
    expect(duplicateEnd.violation?.code).toBe('ILLEGAL_TRANSITION');
    expect(duplicateEnd.violation?.detail?.['reason']).toBe(
      'turn/end without open turn'
    );
    expect((await runtime.readAllEvents(sid)).map((e) => e.type)).toEqual([
      'turn/start',
      'turn/end',
    ]);
    await runtime.close();
  });
});
