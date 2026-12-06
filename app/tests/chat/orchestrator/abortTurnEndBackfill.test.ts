/**
 * 真机缺陷（2026-10-16）：「切走会话 ⇒ 长任务被中止，切回呈现**假空闲**」。
 *
 * 取证链（本机 18990，会话 `session_mva6u12hcfb812df09`）：运行中的长任务在切走会话时
 * 被客户端 `stopAndFlush() → stopMessage() → controller.abort()` 中止；后端事件日志停在
 * `seq=680 assistant/thinking`，**没有 `turn/end`** ⇒ 事件派生拿不到 `finishReason`
 * ⇒ 切回后前端既不显示"该回复已中断（任务被中止）"，也没有任何终态，用户看到进度冻结、
 * 无报错（Console 亦无 warn/error）的"卡住"。
 *
 * 不变量：`turn/start` ↔ `turn/end` 必须成对。崩溃恢复期已由 `EventLogRepair` 补闭合
 * （`finishReason: 'canceled'`）；本用例钉住"**客户端中止 / 异常穿透**时也补闭合"。
 *
 * 客户端无需改：`ChatMessage` 的中断判据本就是 `finishReason ∈ {canceled, abort}`。
 */
import { describe, expect, it, beforeEach } from 'bun:test';
import { ChatOrchestrator } from '../../../src/chat/orchestrator/ChatOrchestrator.js';
import { createTestHost, createTestSession, sleep } from './helpers.js';
import type { LiriEvent } from '@modules/session/types/events.js';
import {
  __resetTurnEndRegistry,
  hasTurnEnded,
  markTurnEnded,
  releaseTurnEndReservation,
  tryReserveTurnEnd,
} from '../../../src/chat/turnEndRegistry.js';
import { buildTurnEndData } from '../../../src/chat/orchestrator/streamMessageHelpers.js';

const SESSION_ID = 'abort-turn-end';

/** 每个用例隔离单写者登记（全局 Map 按 sessionId 复用） */
beforeEach(() => {
  __resetTurnEndRegistry();
});

/** 收集 `host.appendStreamEvent` 收到的事件（turn/start、turn/end 等） */
function collectEvents(): {
  events: LiriEvent[];
  hook: (
    sid: string,
    ev: LiriEvent
  ) => Promise<{ ok: boolean; tailSeq: number }>;
} {
  const events: LiriEvent[] = [];
  return {
    events,
    hook: async (_sid: string, ev: LiriEvent) => {
      events.push(ev);
      return { ok: true, tailSeq: events.length };
    },
  };
}

const turnEnds = (events: LiriEvent[]): LiriEvent[] =>
  events.filter((e) => e.type === 'turn/end');

describe('中止补齐 turn/end（切会话杀长任务后不再呈现假空闲）', () => {
  it('客户端中止（`.return()`，等价切走/断连）⇒ 补写恰好一条 `turn/end{canceled}`', async () => {
    const session = createTestSession({ id: SESSION_ID });
    const { events, hook } = collectEvents();
    const host = createTestHost({
      session,
      llmChunks: [{ content: 'a' }, { content: 'b' }, { content: 'c' }],
      appendStreamEvent: hook as never,
    });
    const orch = new ChatOrchestrator({ host });

    const gen = orch.streamMessage('hi', { sessionId: SESSION_ID });
    // 消费直到 `turn/start` 落盘 —— 中止必须发生在 turn **已开**之后，否则兜底不该补写
    // （若在此就断言不到 turn/start，本用例会红：避免"中止得太早"造成的假绿）
    for (let i = 0; i < 50; i++) {
      if (events.some((e) => e.type === 'turn/start')) break;
      const r = await gen.next();
      if (r.done) break;
    }
    expect(events.some((e) => e.type === 'turn/start')).toBe(true);

    // 模拟消费方中止：真实链路是 CoreAPIImpl 在 finally 里 `generator.return()`
    await gen.return(undefined as never);
    await sleep(50);

    const ends = turnEnds(events);
    expect(ends.length).toBe(1);
    expect((ends[0]!.data as { finishReason?: string }).finishReason).toBe(
      'canceled'
    );
  });

  it('兜底补写 canceled 成功后 ⇒ 登记该 turn 已闭合（后续写者不得再写第二条）', async () => {
    const session = createTestSession({ id: SESSION_ID });
    const { events, hook } = collectEvents();
    const host = createTestHost({
      session,
      llmChunks: [{ content: 'a' }, { content: 'b' }],
      appendStreamEvent: hook as never,
    });
    const orch = new ChatOrchestrator({ host });

    const gen = orch.streamMessage('hi', { sessionId: SESSION_ID });
    for (let i = 0; i < 50; i++) {
      if (events.some((e) => e.type === 'turn/start')) break;
      const r = await gen.next();
      if (r.done) break;
    }
    await gen.return(undefined as never);
    await sleep(50);

    expect(turnEnds(events).length).toBe(1);
    // 真机 session_mx392b9sa4f279dbb6 turn 21：只查不登记 ⇒ 正常 finalize 再写一条
    expect(hasTurnEnded(SESSION_ID, 1)).toBe(true);
  });

  it('正常结束 ⇒ 仍恰好一条 `turn/end`（兜底不得重复补写）', async () => {
    const session = createTestSession({ id: SESSION_ID });
    const { events, hook } = collectEvents();
    const host = createTestHost({
      session,
      llmChunks: [{ content: 'ok' }],
      appendStreamEvent: hook as never,
    });
    const orch = new ChatOrchestrator({ host });

    for await (const _chunk of orch.streamMessage('hi', {
      sessionId: SESSION_ID,
    })) {
      void _chunk;
    }

    const ends = turnEnds(events);
    expect(events.some((e) => e.type === 'turn/start')).toBe(true);
    expect(ends.length).toBe(1);
    expect((ends[0]!.data as { finishReason?: string }).finishReason).toBe(
      'stop'
    );
  });

  it('该 turn 已由其它写者闭合（实测 awaiting_approval 场景）⇒ 兜底不再补 canceled', async () => {
    const session = createTestSession({ id: SESSION_ID });
    const { events, hook } = collectEvents();
    const host = createTestHost({
      session,
      llmChunks: [{ content: 'a' }, { content: 'b' }],
      appendStreamEvent: hook as never,
    });
    const orch = new ChatOrchestrator({ host });

    const gen = orch.streamMessage('hi', { sessionId: SESSION_ID });
    for (let i = 0; i < 50; i++) {
      if (events.some((e) => e.type === 'turn/start')) break;
      const r = await gen.next();
      if (r.done) break;
    }
    expect(events.some((e) => e.type === 'turn/start')).toBe(true);

    // 先登记"该 turn 已闭合"（等价管理层 finalize 已写 turn/end）
    markTurnEnded(SESSION_ID, 1);
    await gen.return(undefined as never);
    await sleep(50);

    // 兜底不得再写第二条（否则前端把"等待审批"显示成"生成中断"）
    expect(turnEnds(events).length).toBe(0);
  });
});

describe('turn/end 原子占位（并发写者只允许一个）', () => {
  it('首次占位成功，重复占位失败；归还可再次占位', () => {
    expect(tryReserveTurnEnd(SESSION_ID, 7)).toBe(true);
    expect(tryReserveTurnEnd(SESSION_ID, 7)).toBe(false);
    expect(hasTurnEnded(SESSION_ID, 7)).toBe(true);

    releaseTurnEndReservation(SESSION_ID, 7);
    expect(hasTurnEnded(SESSION_ID, 7)).toBe(false);
    expect(tryReserveTurnEnd(SESSION_ID, 7)).toBe(true);
  });

  it('不同 turn / 不同会话互不影响', () => {
    expect(tryReserveTurnEnd(SESSION_ID, 1)).toBe(true);
    expect(tryReserveTurnEnd(SESSION_ID, 2)).toBe(true);
    expect(tryReserveTurnEnd('other-session', 1)).toBe(true);
  });
});

// R-08（2026-12-06，事故 `session_mxa7h10r0a91d1ba17`）：turn 1 只有 `finishReason=error`、
// 无任何详情 ⇒ 事件侧无法归因。本组钉住 `turn/end` 失败载荷的字段契约。
describe('R-08：turn/end 错误详情', () => {
  it('有 errorDetail ⇒ 附带 errorCode/errorMessage', () => {
    expect(
      buildTurnEndData({
        turn: 3,
        finishReason: 'error',
        errorDetail: 'network down',
      })
    ).toEqual({
      turn: 3,
      finishReason: 'error',
      errorCode: 'STREAM_INTERRUPTED',
      errorMessage: 'network down',
    });
  });

  it('无 errorDetail ⇒ 不臆造错误字段（正常/中止轮保持原载荷）', () => {
    expect(buildTurnEndData({ turn: 1, finishReason: 'stop' })).toEqual({
      turn: 1,
      finishReason: 'stop',
    });
  });
});
