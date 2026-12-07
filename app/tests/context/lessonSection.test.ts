/**
 * lesson 动态段（P1，2026-12-07）
 *
 * 钉住三件事：
 * ① 总开关默认关闭（缺省 / 非法值 ⇒ 不注入，零行为变更）；
 * ② 打开后只渲染当前项目、已生效、未过期的教训；
 * ③ 段必须 `cacheBreak: true`（只在动态区，不击穿稳定前缀）。
 */
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'bun:test';

import { MS_PER_DAY } from '@openliri/infra/constants';
import {
  getAppliedLessons,
  LessonStore,
  resetLessonApplicationsForTest,
  type LessonContent,
} from '@modules/tasks';
import {
  buildLessonSection,
  isLessonInjectionEnabled,
} from '../../src/context/promptSections/lessonSection';

const WORKSPACE = 'ws1';

let dir: string;
let previous: string | undefined;
let previousGlobal: string | undefined;

beforeEach(() => {
  previous = process.env.LIRI_LESSON;
  previousGlobal = process.env.LIRI_LESSON_GLOBAL;
  // 测试隔离：两个开关都从「未设置」起跑（单个用例内再显式打开）。
  delete process.env.LIRI_LESSON_GLOBAL;
  dir = mkdtempSync(join(tmpdir(), 'lesson-section-'));
  resetLessonApplicationsForTest();
});

afterEach(() => {
  rmSync(dir, { recursive: true, force: true });
  if (previous === undefined) delete process.env.LIRI_LESSON;
  else process.env.LIRI_LESSON = previous;
  if (previousGlobal === undefined) delete process.env.LIRI_LESSON_GLOBAL;
  else process.env.LIRI_LESSON_GLOBAL = previousGlobal;
});

function content(over: Partial<LessonContent> = {}): LessonContent {
  return {
    id: 'abc123abc123',
    scope: 'project',
    workspaceId: WORKSPACE,
    trigger: { categories: ['tool_failure'] },
    mistake: '未先定位失败原因',
    evidence: [
      {
        sessionId: 's1',
        turnNumber: 1,
        eventSeqs: [1, 2],
        attribution: 'tool_failure',
        source: 'turn_quality',
      },
    ],
    confidence: 0.5,
    ...over,
  };
}

function seed(store: LessonStore, now = 1_000): void {
  store.save(content(), now);
  const draft = store.list()[0];
  const withCorrection = store.setCorrection(draft, '先读失败日志再改代码')!;
  store.enable(withCorrection, now);
}

describe('buildLessonSection（默认关闭 + 动态段）', () => {
  it('总开关缺省 / 非法值 ⇒ 返回 null（零行为变更）', () => {
    delete process.env.LIRI_LESSON;
    expect(isLessonInjectionEnabled()).toBe(false);
    const store = new LessonStore(dir);
    seed(store);
    expect(buildLessonSection({ store, workspaceId: WORKSPACE })).toBeNull();

    process.env.LIRI_LESSON = 'yes';
    expect(isLessonInjectionEnabled()).toBe(false);
    expect(buildLessonSection({ store, workspaceId: WORKSPACE })).toBeNull();
  });

  it('打开但无生效教训 ⇒ 返回 null', () => {
    process.env.LIRI_LESSON = '1';
    const store = new LessonStore(dir);
    expect(buildLessonSection({ store, workspaceId: WORKSPACE })).toBeNull();
  });

  it('打开 + 项目匹配 ⇒ 返回 cacheBreak 段，正文带教训 id', async () => {
    process.env.LIRI_LESSON = 'true';
    const store = new LessonStore(dir);
    seed(store);

    const section = buildLessonSection({
      store,
      workspaceId: WORKSPACE,
      now: 2_000,
      sessionId: 'sess-1',
    });
    expect(section).not.toBeNull();
    expect(section?.name).toBe('lesson');
    expect(section?.cacheBreak).toBe(true);

    const text = String(await section?.compute());
    expect(text).toContain('## 教训');
    expect(text).toContain('<!-- LESSON:BEGIN id=abc123abc123');
    expect(text).toContain('先读失败日志再改代码');
    // 设计 §6：整段上下文增量 ≤800 字
    expect(text.length).toBeLessThanOrEqual(800);
    // P2：注入即记命中（hits +1 / lastAppliedAt）
    expect(store.list()[0].hits).toBe(1);
    expect(store.list()[0].lastAppliedAt).toBe(2_000);
    // P2：本轮注入登记（供工具前提示 / 收尾检查）
    expect(getAppliedLessons('sess-1', 2_000).map((l) => l.id)).toEqual([
      'abc123abc123',
    ]);
  });

  it('关闭开关 ⇒ 清空上一轮的注入登记', () => {
    process.env.LIRI_LESSON = '1';
    const store = new LessonStore(dir);
    seed(store);

    buildLessonSection({
      store,
      workspaceId: WORKSPACE,
      now: 2_000,
      sessionId: 'sess-1',
    });
    expect(getAppliedLessons('sess-1', 2_000)).toHaveLength(1);

    delete process.env.LIRI_LESSON;
    buildLessonSection({
      store,
      workspaceId: WORKSPACE,
      now: 3_000,
      sessionId: 'sess-1',
    });
    expect(getAppliedLessons('sess-1', 3_000)).toEqual([]);
  });

  it('全局教训默认不注入；LIRI_LESSON_GLOBAL=1 时才纳入', async () => {
    process.env.LIRI_LESSON = '1';
    const store = new LessonStore(dir);
    seed(store, 1_000);
    // 人工提升为全局（14 天有效期从提升时刻起算）
    expect(
      store.promote(store.list()[0], '多个项目复现', 1_500)
    ).not.toBeNull();

    expect(
      buildLessonSection({ store, workspaceId: WORKSPACE, now: 2_000 })
    ).toBeNull();

    process.env.LIRI_LESSON_GLOBAL = '1';
    const section = buildLessonSection({
      store,
      workspaceId: WORKSPACE,
      now: 2_000,
    });
    expect(section).not.toBeNull();
    expect(String(await section?.compute())).toContain(
      '<!-- LESSON:BEGIN id=abc123abc123'
    );
  });

  it('项目不匹配 / 已过期 ⇒ 返回 null', () => {
    process.env.LIRI_LESSON = '1';
    const store = new LessonStore(dir);
    seed(store, 1_000);

    expect(
      buildLessonSection({ store, workspaceId: 'other-ws', now: 2_000 })
    ).toBeNull();
    expect(
      buildLessonSection({
        store,
        workspaceId: WORKSPACE,
        now: 1_000 + 31 * MS_PER_DAY,
      })
    ).toBeNull();
  });
});
