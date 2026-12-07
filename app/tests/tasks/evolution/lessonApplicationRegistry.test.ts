/**
 * 本轮注入教训的进程内登记（P2，2026-12-07）
 *
 * 钉住：按会话覆盖、只存摘要、TTL 过期即空、可显式清空。
 */
import { afterEach, describe, expect, it } from 'bun:test';

import {
  clearLessonApplication,
  getAppliedLessons,
  LESSON_ACTIVE,
  LESSON_APPLIED_TTL_MS,
  recordLessonApplication,
  resetLessonApplicationsForTest,
  type Lesson,
} from '@modules/tasks';

function lesson(id: string, tools: string[] = []): Lesson {
  return {
    id,
    scope: 'project',
    workspaceId: 'ws1',
    trigger: { tools },
    mistake: `错误 ${id}`,
    correction: `纠正 ${id}`,
    evidence: [],
    confidence: 0.5,
    status: LESSON_ACTIVE,
    hits: 0,
    positiveOutcomes: 0,
    createdAt: 0,
  };
}

afterEach(() => resetLessonApplicationsForTest());

describe('lessonApplicationRegistry', () => {
  it('按会话记录摘要（id / mistake / correction / tools）', () => {
    recordLessonApplication('s1', [lesson('a', ['Bash']), lesson('b')], 1_000);
    expect(getAppliedLessons('s1', 1_000)).toEqual([
      {
        id: 'a',
        mistake: '错误 a',
        correction: '纠正 a',
        tools: ['Bash'],
      },
      { id: 'b', mistake: '错误 b', correction: '纠正 b', tools: [] },
    ]);
    // 其他会话互不影响
    expect(getAppliedLessons('s2', 1_000)).toEqual([]);
  });

  it('同一会话再次记录 ⇒ 覆盖上一轮，不累积', () => {
    recordLessonApplication('s1', [lesson('a')], 1_000);
    recordLessonApplication('s1', [lesson('b')], 2_000);
    expect(getAppliedLessons('s1', 2_000).map((l) => l.id)).toEqual(['b']);
  });

  it('TTL 外 ⇒ 自动过期并删除', () => {
    recordLessonApplication('s1', [lesson('a')], 1_000);
    expect(getAppliedLessons('s1', 1_000 + LESSON_APPLIED_TTL_MS + 1)).toEqual(
      []
    );
  });

  it('显式清空 ⇒ 无登记', () => {
    recordLessonApplication('s1', [lesson('a')], 1_000);
    clearLessonApplication('s1');
    expect(getAppliedLessons('s1', 1_000)).toEqual([]);
  });
});
