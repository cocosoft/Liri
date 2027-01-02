/**
 * L4（2026-12-12）：`ChatRollback.resolveInteraction` 的「答复 ⇒ 续跑」接线。
 *
 * 覆盖四种分支（判定口径见 `manager/rollback.ts` 的 L4 注释）：
 *   ① 无进程内等待者 + 事件日志显示「仍挂起」+ 会话空闲 ⇒ 落盘回答（不打终态标记）
 *      → 登记一次性答案注入 → 触发服务端内部续跑；
 *   ② 会话仍在执行 ⇒ **不**续跑（不并发第二跑），回答仍落盘并打 `answeredAfterExpiry`；
 *   ③ 事件日志显示已解析（或旧事件无 `toolCallId`）⇒ 退回既有"只落盘"行为；
 *   ④ 未接线（宿主未提供通道）⇒ 行为与 L4 之前逐字一致（不崩、不谎报）。
 */
import { describe, expect, it, beforeEach } from 'bun:test';

import { ChatRollback } from '../../src/chat/manager/rollback';
import type { SessionGateway } from '@modules/session/SessionGateway';
import type { TestEventLog } from '../helpers/TestEventLog';
import type { MessageService } from '../../src/chat/services/MessageService';
import type { LiriEvent } from '@modules/session/types/events.js';
import type { PendingInteractionEntry } from '@openliri/infra/utils/pendingInteractions';
import { getQuestionAnswerResumeRegistry } from '../../src/chat/services/questionAnswerResume';

const SID = 's1';
const QID = 'q1';

function ev(
  type: string,
  data: Record<string, unknown>,
  seq: number
): LiriEvent {
  return {
    type,
    seq,
    time: 1000 + seq,
    sessionId: SID,
    data,
  } as unknown as LiriEvent;
}

/** 事件日志替身：按给定事件返回（`getTailSeq` 固定，便于验证窗口下界） */
function fakeLog(events: LiriEvent[]): TestEventLog {
  return {
    getTailSeq: async () => 100,
    read: async () => events,
  } as unknown as TestEventLog;
}

interface Harness {
  rollback: ChatRollback;
  persistedMeta: Array<Record<string, unknown>>;
  resumeRuns: string[];
}

function makeHarness(options: {
  events?: LiriEvent[];
  executing?: boolean;
  wired?: boolean;
  /** 续跑生成器：默认 2 个 chunk 后结束 */
  drain?: (sessionId: string) => AsyncIterable<unknown>;
}): Harness {
  const persistedMeta: Array<Record<string, unknown>> = [];
  const resumeRuns: string[] = [];
  const wired = options.wired !== false;

  const rollback = new ChatRollback(
    {
      // 关键：空表 ⇒ 走"无进程内等待者"分支
      getPendingInteractions: () => new Map<string, PendingInteractionEntry>(),
      getMessageService: () =>
        ({
          createUserMessage: (
            content: string,
            opts?: { metadata?: Record<string, unknown> }
          ) => ({ id: 'm-answer', role: 'user', content, ...opts }),
        }) as unknown as MessageService,
      addAndPersistMessage: async (_sid, message) => {
        persistedMeta.push(
          ((message as { metadata?: Record<string, unknown> }).metadata ??
            {}) as Record<string, unknown>
        );
      },
      getRollbackIntegrations: () => new Map(),
      getPermissionManager: () => null,
      getSessionGateway: () =>
        ({
          getSession: async () => ({ id: SID }),
        }) as unknown as SessionGateway,
      ...(wired
        ? {
            isSessionExecuting: () => options.executing === true,
            resumeStreamForAnswer: (sessionId: string) => {
              resumeRuns.push(sessionId);
              return (
                options.drain?.(sessionId) ??
                (async function* () {
                  yield 'chunk-1';
                  yield 'chunk-2';
                })()
              );
            },
          }
        : {}),
    },
    async () => options.events ?? []
  );

  return { rollback, persistedMeta, resumeRuns };
}

/** 一个"仍挂起且带 toolCallId"的事件流 */
const PENDING_EVENTS = [
  ev('turn/start', { turn: 1 }, 1),
  ev('assistant/question', { questionId: QID, toolCallId: 'call_1' }, 2),
];

/** 等待后台续跑被驱动（fire-and-forget ⇒ 轮询事件而非猜测） */
async function waitForResume(
  harness: Harness,
  expected: number,
  timeoutMs = 500
): Promise<void> {
  const start = Date.now();
  while (harness.resumeRuns.length < expected) {
    if (Date.now() - start > timeoutMs) return;
    await new Promise((r) => setTimeout(r, 5));
  }
}

describe('ChatRollback.resolveInteraction — L4 答复触发续跑', () => {
  beforeEach(() => {
    getQuestionAnswerResumeRegistry().clearAll();
  });

  it('① 仍挂起 + 空闲 ⇒ 落盘回答（无终态标记）并触发续跑', async () => {
    const harness = makeHarness({ events: PENDING_EVENTS });
    const ok = await harness.rollback.resolveInteraction(QID, ['A'], SID);
    expect(ok).toBe(true);
    expect(harness.persistedMeta[0]).toMatchObject({ questionId: QID });
    // 有续跑 ⇒ 不得标成"过期后回答"的终态答复
    expect(harness.persistedMeta[0]?.answeredAfterExpiry).toBeUndefined();
    await waitForResume(harness, 1);
    expect(harness.resumeRuns).toEqual([SID]);
  });

  it('② 会话仍在执行 ⇒ 不续跑，回答落盘并如实标 answeredAfterExpiry', async () => {
    const harness = makeHarness({ events: PENDING_EVENTS, executing: true });
    const ok = await harness.rollback.resolveInteraction(QID, ['A'], SID);
    expect(ok).toBe(true);
    expect(harness.persistedMeta[0]?.answeredAfterExpiry).toBe(true);
    await waitForResume(harness, 1, 80);
    expect(harness.resumeRuns).toEqual([]);
    // 未消费的答案注入不得残留（避免下次无关续跑误用）
    expect(getQuestionAnswerResumeRegistry().size()).toBe(0);
  });

  it('③ 已解析（user/message 答复在案）⇒ 只落盘，不续跑', async () => {
    const harness = makeHarness({
      events: [
        ...PENDING_EVENTS,
        ev('user/message', { content: 'A', questionId: QID }, 3),
      ],
    });
    const ok = await harness.rollback.resolveInteraction(QID, ['A'], SID);
    expect(ok).toBe(true);
    expect(harness.persistedMeta[0]?.answeredAfterExpiry).toBe(true);
    await waitForResume(harness, 1, 80);
    expect(harness.resumeRuns).toEqual([]);
  });

  it('③ 旧事件无 toolCallId ⇒ 无法定位续跑目标，退回只落盘', async () => {
    const harness = makeHarness({
      events: [
        ev('turn/start', { turn: 1 }, 1),
        ev('assistant/question', { questionId: QID }, 2),
      ],
    });
    const ok = await harness.rollback.resolveInteraction(QID, ['A'], SID);
    expect(ok).toBe(true);
    expect(harness.persistedMeta[0]?.answeredAfterExpiry).toBe(true);
    await waitForResume(harness, 1, 80);
    expect(harness.resumeRuns).toEqual([]);
  });

  it('④ 租约失败（未接线）⇒ 行为与 L4 前一致：只落盘 + 终态标记', async () => {
    const harness = makeHarness({ wired: false });
    const ok = await harness.rollback.resolveInteraction(QID, ['A'], SID);
    expect(ok).toBe(true);
    expect(harness.persistedMeta[0]?.answeredAfterExpiry).toBe(true);
    expect(harness.resumeRuns).toEqual([]);
  });

  it('② 续跑抛错 ⇒ 清理未消费的注入（不把旧答案留给下一次续跑）', async () => {
    const harness = makeHarness({
      events: PENDING_EVENTS,
      drain: () =>
        (async function* () {
          throw new Error('resume boom');
        })(),
    });
    const ok = await harness.rollback.resolveInteraction(QID, ['A'], SID);
    expect(ok).toBe(true);
    await waitForResume(harness, 1);
    // 交给后台任务清理：轮询直到注入表清空（不假设时序）
    const start = Date.now();
    while (getQuestionAnswerResumeRegistry().size() > 0) {
      if (Date.now() - start > 500) break;
      await new Promise((r) => setTimeout(r, 5));
    }
    expect(getQuestionAnswerResumeRegistry().size()).toBe(0);
  });
});
