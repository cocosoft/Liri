/**
 * L4（2026-12-12）：提问「答复 ⇒ 续跑」后端链路单测。
 *
 * 覆盖三件事：
 *   ① 持久化定位 —— `findPendingSuspension` 能按 questionId 取回 `toolCallId`（且只认未解析、
 *      尾轮未收口的提问）；
 *   ② 事件扫描入口 —— `findPendingQuestionToolCallId` 走事件日志的窗口与类型过滤；
 *   ③ 一次性答案注入 —— 登记/取走/覆盖/清理语义（取走即消费，绝不重复注入）。
 */
import { describe, it, expect } from 'bun:test';
import type { LiriEvent } from '@modules/session/types/events.js';
import type { EventLogStorage } from '@modules/session';
import {
  findPendingSuspension,
  projectPendingSuspensions,
} from '../../src/chat/services/pendingSuspensions.js';
import { QuestionAnswerResumeRegistry } from '../../src/chat/services/questionAnswerResume.js';
import {
  findPendingQuestionToolCallId,
  QUESTION_SCAN_EVENT_WINDOW,
} from '../../src/chat/manager/questionResume.js';

const SID = 'session_l4';

function ev(
  type: string,
  data: Record<string, unknown>,
  time: number,
  seq: number
): LiriEvent {
  return { type, seq, time, sessionId: SID, data } as unknown as LiriEvent;
}

describe('findPendingSuspension（按 questionId 定位可续跑提问）', () => {
  it('未答 + 尾轮未收口 ⇒ 取回 toolCallId', () => {
    const events = [
      ev('turn/start', { turn: 1 }, 1000, 1),
      ev(
        'assistant/question',
        { questionId: 'q1', question: '继续？', toolCallId: 'call_1' },
        1200,
        2
      ),
    ];
    const found = findPendingSuspension(events, 'q1', { sessionId: SID });
    expect(found?.refId).toBe('q1');
    expect(found?.toolCallId).toBe('call_1');
  });

  it('旧事件无 toolCallId ⇒ 条目存在但 toolCallId 缺失（不伪造）', () => {
    const events = [
      ev('turn/start', { turn: 1 }, 1000, 1),
      ev('assistant/question', { questionId: 'q1' }, 1200, 2),
    ];
    const found = findPendingSuspension(events, 'q1', { sessionId: SID });
    expect(found).toBeDefined();
    expect(found?.toolCallId).toBeUndefined();
  });

  it('已答（user/message.questionId 匹配）⇒ 不再是挂起项', () => {
    const events = [
      ev('turn/start', { turn: 1 }, 1000, 1),
      ev('assistant/question', { questionId: 'q1', toolCallId: 'c1' }, 1200, 2),
      ev('user/message', { content: '继续', questionId: 'q1' }, 1500, 3),
    ];
    expect(
      findPendingSuspension(events, 'q1', { sessionId: SID })
    ).toBeUndefined();
  });

  it('尾轮已收口（turn/end）⇒ 无挂起（提问随轮结束作废）', () => {
    const events = [
      ev('turn/start', { turn: 1 }, 1000, 1),
      ev('assistant/question', { questionId: 'q1', toolCallId: 'c1' }, 1200, 2),
      ev('turn/end', { turn: 1, finishReason: 'stop' }, 1500, 3),
    ];
    expect(
      findPendingSuspension(events, 'q1', { sessionId: SID })
    ).toBeUndefined();
  });

  it('questionId 不匹配 ⇒ undefined（不误把别的提问当成本次答复的目标）', () => {
    const events = [
      ev('turn/start', { turn: 1 }, 1000, 1),
      ev('assistant/question', { questionId: 'q1', toolCallId: 'c1' }, 1200, 2),
    ];
    expect(
      findPendingSuspension(events, 'q2', { sessionId: SID })
    ).toBeUndefined();
  });

  it('清单投影与精确定位同源（带 toolCallId 的条目一致）', () => {
    const events = [
      ev('turn/start', { turn: 1 }, 1000, 1),
      ev('assistant/question', { questionId: 'q1', toolCallId: 'c1' }, 1200, 2),
    ];
    expect(projectPendingSuspensions(events, { sessionId: SID })[0]).toEqual(
      findPendingSuspension(events, 'q1', { sessionId: SID })
    );
  });
});

describe('findPendingQuestionToolCallId（事件日志入口）', () => {
  function fakeLog(events: LiriEvent[]): {
    log: EventLogStorage;
    calls: Array<{ fromSeq: number; types?: readonly string[] }>;
  } {
    const calls: Array<{ fromSeq: number; types?: readonly string[] }> = [];
    const log = {
      getTailSeq: async () => 5000,
      read: async (query: { fromSeq: number; types?: readonly string[] }) => {
        calls.push(query);
        return events;
      },
    } as unknown as EventLogStorage;
    return { log, calls };
  }

  it('命中：返回该提问所属调用 id，并按窗口 + 类型过滤读取', async () => {
    const { log, calls } = fakeLog([
      ev('turn/start', { turn: 1 }, 1000, 1),
      ev('assistant/question', { questionId: 'q1', toolCallId: 'c1' }, 1200, 2),
    ]);
    const found = await findPendingQuestionToolCallId(log, SID, 'q1');
    expect(found).toBe('c1');
    expect(calls[0]?.fromSeq).toBe(5000 - QUESTION_SCAN_EVENT_WINDOW);
    expect(calls[0]?.types).toContain('assistant/question');
  });

  it('窗口下界不为负（事件日志 fromSeq 从 1 起）', async () => {
    const calls: Array<{ fromSeq: number }> = [];
    const log = {
      getTailSeq: async () => 10,
      read: async (query: { fromSeq: number }) => {
        calls.push(query);
        return [];
      },
    } as unknown as EventLogStorage;
    expect(await findPendingQuestionToolCallId(log, SID, 'q1')).toBeUndefined();
    expect(calls[0]?.fromSeq).toBe(1);
  });
});

describe('QuestionAnswerResumeRegistry（一次性答案注入）', () => {
  it('登记 ⇒ 取走即消费（第二次取走为 undefined）', () => {
    const registry = new QuestionAnswerResumeRegistry(() => 1000);
    registry.register(SID, 'call_1', ['A', 'B']);
    expect(registry.peek(SID)?.toolCallId).toBe('call_1');
    expect(registry.take(SID)?.answers).toEqual(['A', 'B']);
    expect(registry.take(SID)).toBeUndefined();
    expect(registry.size()).toBe(0);
  });

  it('同会话新答复覆盖旧答复（单槽，不会重复注入两条）', () => {
    const registry = new QuestionAnswerResumeRegistry(() => 1000);
    registry.register(SID, 'call_1', ['A']);
    registry.register(SID, 'call_2', ['B']);
    expect(registry.size()).toBe(1);
    expect(registry.take(SID)).toMatchObject({
      toolCallId: 'call_2',
      answers: ['B'],
    });
  });

  it('空答案 / 缺 toolCallId ⇒ 不登记（不制造"注入空答案"）', () => {
    const registry = new QuestionAnswerResumeRegistry(() => 1000);
    registry.register(SID, 'call_1', []);
    registry.register(SID, '', ['A']);
    expect(registry.size()).toBe(0);
  });

  it('答案是副本（外部数组后续变更不影响已登记条目）', () => {
    const registry = new QuestionAnswerResumeRegistry(() => 1000);
    const answers = ['A'];
    registry.register(SID, 'call_1', answers);
    answers.push('B');
    expect(registry.take(SID)?.answers).toEqual(['A']);
  });

  it('clear / clearAll 生效', () => {
    const registry = new QuestionAnswerResumeRegistry(() => 1000);
    registry.register(SID, 'call_1', ['A']);
    expect(registry.clear(SID)).toBe(true);
    expect(registry.clear(SID)).toBe(false);
    registry.register(SID, 'call_1', ['A']);
    registry.clearAll();
    expect(registry.size()).toBe(0);
  });
});
