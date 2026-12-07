/**
 * 教训台账（P0，2026-12-07）
 *
 * 钉住四件事：
 * ① **台账幂等**：同会话同轮同类 ⇒ 同 id；重复扫描不新增、不覆盖人工补充；
 * ② **状态迁移**：`lesson_draft → lesson_active → lesson_retired`，启用前必须有 correction；
 * ③ **采集是确定性映射**：候选 → 草稿，`correction` 不生成；取不到事件序号不产出；
 * ④ **命令面**：scan / set / enable / disable / delete 的校验与可照抄提示。
 */
import { existsSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'bun:test';

import { MS_PER_DAY } from '@openliri/infra/constants';
import type { LiriEvent } from '@modules/session/types/events';
import {
  buildLearningCandidates,
  buildLessonDrafts,
  computeLessonId,
  LESSON_ACTIVE,
  LESSON_DRAFT,
  LESSON_GLOBAL_TTL_DAYS,
  LESSON_MISTAKE_BY_CATEGORY,
  LESSON_RETIRED,
  LessonStore,
  type LessonContent,
  type TurnQualityPayload,
} from '@modules/tasks';
import { createLessonCommand } from '../../../src/commands/builtin/lesson/Lesson';

function quality(over: Partial<TurnQualityPayload> = {}): TurnQualityPayload {
  return {
    turnNumber: 1,
    score: 0.2,
    evaluatorVersion: 'v1',
    components: { completion: 1, verdict: 0.5, toolThrash: 1, cost: 1 },
    signals: {
      status: 'completed',
      toolCalls: 2,
      inputTokens: 10,
      outputTokens: 10,
    },
    reviewed: false,
    ...over,
  };
}

function ev(
  type: string,
  seq: number,
  data: Record<string, unknown>
): LiriEvent {
  return {
    type,
    seq,
    time: seq,
    sessionId: 's1',
    data,
  } as unknown as LiriEvent;
}

function content(over: Partial<LessonContent> = {}): LessonContent {
  return {
    id: 'abc123abc123',
    scope: 'project',
    workspaceId: 'ws1',
    trigger: { categories: ['low_value_answer'] },
    mistake: LESSON_MISTAKE_BY_CATEGORY.low_value_answer,
    evidence: [
      {
        sessionId: 's1',
        turnNumber: 1,
        eventSeqs: [1, 2],
        attribution: 'low_value_answer',
        source: 'turn_quality',
      },
    ],
    confidence: 0.5,
    ...over,
  };
}

let dir: string;
afterEach(() => rmSync(dir, { recursive: true, force: true }));

function tempStore(): LessonStore {
  dir = mkdtempSync(join(tmpdir(), 'lesson-store-'));
  return new LessonStore(dir);
}

describe('LessonStore（P0 台账）', () => {
  it('save 幂等：同 id 第二次 existing，不覆盖已补的 correction', () => {
    const store = tempStore();
    expect(store.save(content(), 100)).toBe('created');
    const draft = store.list()[0];
    expect(draft.status).toBe(LESSON_DRAFT);
    expect(draft.hits).toBe(0);
    expect(draft.correction).toBeUndefined();

    const updated = store.setCorrection(draft, '先定位失败原因再继续');
    expect(updated?.correction).toBe('先定位失败原因再继续');

    expect(store.save(content(), 200)).toBe('existing');
    expect(store.list()[0].correction).toBe('先定位失败原因再继续');
    expect(store.list()[0].createdAt).toBe(100);
  });

  it('enable 要求 correction；启用后写 expiresAt，disable 后终态且幂等', () => {
    const store = tempStore();
    store.save(content(), 100);
    const draft = store.list()[0];

    expect(store.enable(draft, 200)).toBeNull();

    const withCorrection = store.setCorrection(draft, '先读日志再改代码')!;
    const active = store.enable(withCorrection, 300)!;
    expect(active.status).toBe(LESSON_ACTIVE);
    expect(active.expiresAt).toBeGreaterThan(300);

    const retired = store.disable(active, 400);
    expect(retired.status).toBe(LESSON_RETIRED);
    expect(retired.retiredAt).toBe(400);
    // 已停用 ⇒ 原样返回（不重复写）
    expect(store.disable(retired, 500)).toBe(retired);
    // 停用后不可再改 / 再启用
    expect(store.setCorrection(retired, 'x')).toBeNull();
    expect(store.enable(retired, 600)).toBeNull();
  });

  it('delete 删除文件；重复删除返回 false', () => {
    const store = tempStore();
    store.save(content(), 100);
    expect(store.list()).toHaveLength(1);
    expect(store.delete('abc123abc123')).toBe(true);
    expect(store.list()).toHaveLength(0);
    expect(store.delete('abc123abc123')).toBe(false);
  });

  it('promote 只接受已生效的项目教训；理由必填；提升后 14 天且移除项目键', () => {
    const store = tempStore();
    store.save(content(), 100);
    const draft = store.list()[0];
    // 草稿尚未生效 ⇒ 不可提升
    expect(store.promote(draft, '跨项目复现', 200)).toBeNull();

    const active = store.enable(store.setCorrection(draft, '先读日志')!, 300)!;
    // 理由必填（空白视为空）
    expect(store.promote(active, '   ', 400)).toBeNull();

    const promoted = store.promote(active, '多个项目都遇到同类失败', 400)!;
    expect(promoted.scope).toBe('global');
    expect(promoted.workspaceId).toBeUndefined();
    // 状态保持生效，不要求重新 enable
    expect(promoted.status).toBe(LESSON_ACTIVE);
    expect(promoted.promotedAt).toBe(400);
    expect(promoted.promotionNote).toBe('多个项目都遇到同类失败');
    expect(promoted.expiresAt).toBe(400 + LESSON_GLOBAL_TTL_DAYS * MS_PER_DAY);

    // 已是全局 ⇒ 不重复提升；已停用 ⇒ 不可提升
    expect(store.promote(promoted, '再来一次', 500)).toBeNull();
    const retired = store.disable(promoted, 600);
    expect(store.promote(retired, '停用后不可提升', 700)).toBeNull();
  });

  it('find 支持前缀且返回全部匹配', () => {
    const store = tempStore();
    store.save(content({ id: 'aaa111aaa111' }), 100);
    store.save(content({ id: 'aaa222aaa222' }), 200);
    expect(
      store
        .find('aaa')
        .map((l) => l.id)
        .sort()
    ).toEqual(['aaa111aaa111', 'aaa222aaa222']);
    expect(store.find('aaa111')[0].id).toBe('aaa111aaa111');
  });
});

describe('buildLessonDrafts（候选 → 草稿，确定性映射）', () => {
  it('从低分候选生成草稿：id 可复算、mistake 按类别映射、correction 不生成', () => {
    const events = [
      ev('turn/start', 1, { turn: 1 }),
      ev('turn/quality', 2, quality({ turnNumber: 1, score: 0.2 })),
    ];
    const candidates = buildLearningCandidates({
      sessionId: 's1',
      events,
      scoreCutoff: 0.45,
    });
    expect(candidates).toHaveLength(1);

    const drafts = buildLessonDrafts({
      events,
      candidates,
      scope: 'project',
      workspaceId: 'ws1',
    });
    expect(drafts).toHaveLength(1);
    const draft = drafts[0];
    expect(draft.id).toBe(computeLessonId('s1', 1, 'low_value_answer'));
    expect(draft.mistake).toBe(LESSON_MISTAKE_BY_CATEGORY.low_value_answer);
    expect(draft.correction).toBeUndefined();
    expect(draft.scope).toBe('project');
    expect(draft.workspaceId).toBe('ws1');
    expect(draft.trigger.categories).toEqual(['low_value_answer']);
    expect(draft.evidence[0].eventSeqs).toEqual([1, 2]);
    expect(draft.evidence[0].source).toBe('turn_quality');
  });

  it('取不到该轮事件序号 ⇒ 不产出（证据必须可指回）', () => {
    const drafts = buildLessonDrafts({
      events: [],
      candidates: [
        {
          id: 'c1',
          sessionId: 's1',
          turnNumber: 99,
          category: 'tool_failure',
          score: 0.2,
          evidence: ['score=0.20'],
          summary: '第 99 轮 tool_failure',
        },
      ],
      scope: 'project',
      workspaceId: 'ws1',
    });
    expect(drafts).toHaveLength(0);
  });

  it('同候选重复进入 ⇒ 去重为一条', () => {
    const events = [
      ev('turn/start', 1, { turn: 1 }),
      ev('turn/quality', 2, quality({ turnNumber: 1, score: 0.2 })),
    ];
    const candidates = buildLearningCandidates({
      sessionId: 's1',
      events,
      scoreCutoff: 0.45,
    });
    const drafts = buildLessonDrafts({
      events,
      candidates: [...candidates, ...candidates],
      scope: 'global',
    });
    expect(drafts).toHaveLength(1);
    expect(drafts[0].scope).toBe('global');
    expect(drafts[0].workspaceId).toBeUndefined();
  });
});

describe('createLessonCommand（命令层）', () => {
  function setup(events: LiriEvent[], teamDir?: string) {
    dir = mkdtempSync(join(tmpdir(), 'lesson-cmd-'));
    const store = new LessonStore(dir);
    const cmd = createLessonCommand({
      store,
      workspaceId: () => 'ws1',
      listSessionIds: async () => ['s1'],
      readEvents: async () => events,
      readScoreCutoff: async () => 0.45,
      ...(teamDir ? { teamDir: () => teamDir } : {}),
    });
    return { store, cmd };
  }

  const scanEvents = () => [
    ev('turn/start', 1, { turn: 1 }),
    ev('turn/quality', 2, quality({ turnNumber: 1, score: 0.2 })),
  ];

  it('scan 生成草稿；重复 scan 不新增；list 可见', async () => {
    const { store, cmd } = setup(scanEvents());
    const first = await cmd.execute('scan 1', {} as never);
    expect(first.success).toBe(true);
    expect((first.data as { created: number }).created).toBe(1);
    expect(store.list()[0].status).toBe(LESSON_DRAFT);

    const second = await cmd.execute('scan 1', {} as never);
    expect((second.data as { created: number }).created).toBe(0);
    expect((second.data as { existing: number }).existing).toBe(1);

    const listed = await cmd.execute('list', {} as never);
    expect(String(listed.message)).toContain('待补 correction');
    expect((listed.data as { total: number }).total).toBe(1);
  });

  it('enable 前必须有 correction，并给出可照抄命令', async () => {
    const { store, cmd } = setup(scanEvents());
    await cmd.execute('scan 1', {} as never);
    const id = store.list()[0].id;

    const res = await cmd.execute(`enable ${id}`, {} as never);
    expect(res.success).toBe(false);
    expect(String(res.error)).toContain(
      `/lesson set ${id} --correction "正确做法"`
    );
    expect(store.list()[0].status).toBe(LESSON_DRAFT);
  });

  it('set → enable → disable 全链路', async () => {
    const { store, cmd } = setup(scanEvents());
    await cmd.execute('scan 1', {} as never);
    const id = store.list()[0].id;

    const set = await cmd.execute(
      `set ${id} --correction "先读失败日志再改代码"`,
      {} as never
    );
    expect(set.success).toBe(true);
    expect(store.list()[0].correction).toBe('先读失败日志再改代码');

    const enabled = await cmd.execute(`enable ${id}`, {} as never);
    expect(enabled.success).toBe(true);
    expect(store.list()[0].status).toBe(LESSON_ACTIVE);

    const shown = await cmd.execute(`show ${id}`, {} as never);
    expect(String(shown.message)).toContain('先读失败日志再改代码');

    const disabled = await cmd.execute(`disable ${id}`, {} as never);
    expect(disabled.success).toBe(true);
    expect(store.list()[0].status).toBe(LESSON_RETIRED);

    const setAfterRetired = await cmd.execute(
      `set ${id} --correction "改不了"`,
      {} as never
    );
    expect(setAfterRetired.success).toBe(false);
  });

  it('set 支持成对引号与空正文拒绝', async () => {
    const { store, cmd } = setup(scanEvents());
    await cmd.execute('scan 1', {} as never);
    const id = store.list()[0].id;

    await cmd.execute(`set ${id} --correction 「先看日志」`, {} as never);
    expect(store.list()[0].correction).toBe('先看日志');

    const empty = await cmd.execute(`set ${id} --correction`, {} as never);
    expect(empty.success).toBe(false);
    expect(String(empty.error)).toContain('不能为空');
  });

  it('preview 只渲染当前项目已生效教训，并提示总开关', async () => {
    const { store, cmd } = setup(scanEvents());
    await cmd.execute('scan 1', {} as never);
    const id = store.list()[0].id;

    const empty = await cmd.execute('preview', {} as never);
    expect(String(empty.message)).toContain('无可用教训');

    await cmd.execute(`set ${id} --correction "先读日志再改代码"`, {} as never);
    await cmd.execute(`enable ${id}`, {} as never);

    const preview = await cmd.execute('preview', {} as never);
    expect(String(preview.message)).toContain('LESSON:BEGIN');
    expect(String(preview.message)).toContain('LIRI_LESSON=1');
    expect((preview.data as { injected: number }).injected).toBe(1);
  });

  it('scan 复发结算：注入后的同类候选扣置信；重复扫描不重复扣', async () => {
    const { store, cmd } = setup(scanEvents());
    await cmd.execute('scan 1', {} as never);
    const id = store.list()[0].id;
    await cmd.execute(`set ${id} --correction "先读日志"`, {} as never);
    await cmd.execute(`enable ${id}`, {} as never);
    // 模拟一次注入（lastAppliedAt=0）；测试事件的 time=seq，均晚于该基线。
    store.recordApplication([id], 0);

    const first = await cmd.execute('scan 1', {} as never);
    expect((first.data as { newRelapses: number }).newRelapses).toBe(1);
    expect(store.list()[0].confidence).toBeCloseTo(0.4);
    expect(store.list()[0].relapses).toBe(1);

    const second = await cmd.execute('scan 1', {} as never);
    expect((second.data as { newRelapses: number }).newRelapses).toBe(0);
    expect(store.list()[0].confidence).toBeCloseTo(0.4);
  });

  it('confirm 上调置信度；stats 汇总注入 / 正向 / 复发', async () => {
    const { store, cmd } = setup(scanEvents());
    await cmd.execute('scan 1', {} as never);
    const id = store.list()[0].id;
    await cmd.execute(`set ${id} --correction "先读日志"`, {} as never);
    await cmd.execute(`enable ${id}`, {} as never);

    const confirmed = await cmd.execute(`confirm ${id}`, {} as never);
    expect(confirmed.success).toBe(true);
    expect(store.list()[0].positiveOutcomes).toBe(1);
    expect(store.list()[0].confidence).toBeCloseTo(0.55);

    const stats = await cmd.execute('stats', {} as never);
    expect(String(stats.message)).toContain(
      '注入 0 次 / 正向确认 1 次 / 复发 0 次'
    );
    expect((stats.data as { positives: number }).positives).toBe(1);
  });

  it('promote：必须生效且带 --confirm 理由；成功后转全局并在 list / stats 可见', async () => {
    const { store, cmd } = setup(scanEvents());
    await cmd.execute('scan 1', {} as never);
    const id = store.list()[0].id;
    await cmd.execute(`set ${id} --correction "先读日志"`, {} as never);

    // 草稿态不可提升
    const notActive = await cmd.execute(
      `promote ${id} --confirm "多个项目复现"`,
      {} as never
    );
    expect(notActive.success).toBe(false);

    await cmd.execute(`enable ${id}`, {} as never);

    // 缺 --confirm / 理由为空 ⇒ 拒绝
    const noFlag = await cmd.execute(`promote ${id}`, {} as never);
    expect(noFlag.success).toBe(false);
    expect(String(noFlag.error)).toContain('--confirm');
    const emptyNote = await cmd.execute(`promote ${id} --confirm`, {} as never);
    expect(emptyNote.success).toBe(false);
    expect(String(emptyNote.error)).toContain('不能为空');

    const promoted = await cmd.execute(
      `promote ${id} --confirm "多个项目都遇到同类失败"`,
      {} as never
    );
    expect(promoted.success).toBe(true);
    expect(store.list()[0].scope).toBe('global');
    expect(store.list()[0].workspaceId).toBeUndefined();
    expect(store.list()[0].promotionNote).toBe('多个项目都遇到同类失败');
    expect(String(promoted.message)).toContain('LIRI_LESSON_GLOBAL=1');

    // 重复提升 ⇒ 幂等提示
    const again = await cmd.execute(
      `promote ${id} --confirm "重复"`,
      {} as never
    );
    expect(again.success).toBe(true);
    expect(String(again.message)).toContain('已是全局教训');

    const listed = await cmd.execute('list', {} as never);
    expect(String(listed.message)).toContain('（全局）');

    const shown = await cmd.execute(`show ${id}`, {} as never);
    expect(String(shown.message)).toContain('提升于');
    expect(String(shown.message)).toContain('多个项目都遇到同类失败');

    const stats = await cmd.execute('stats', {} as never);
    expect((stats.data as { global: number }).global).toBe(1);
    expect(String(stats.message)).toContain('全局教训：1 条');
  });

  it('sync：默认关闭；开启后镜像全局教训并提示注入开关', async () => {
    const teamDir = mkdtempSync(join(tmpdir(), 'lesson-team-'));
    const { store, cmd } = setup(scanEvents(), teamDir);
    await cmd.execute('scan 1', {} as never);
    const id = store.list()[0].id;
    await cmd.execute(`set ${id} --correction "先读日志"`, {} as never);
    await cmd.execute(`enable ${id}`, {} as never);
    await cmd.execute(`promote ${id} --confirm "跨项目复现"`, {} as never);

    const previous = process.env.LIRI_LESSON_TEAM;
    try {
      delete process.env.LIRI_LESSON_TEAM;
      const disabled = await cmd.execute('sync', {} as never);
      expect(disabled.success).toBe(false);
      expect(String(disabled.error)).toContain('LIRI_LESSON_TEAM=1');

      process.env.LIRI_LESSON_TEAM = '1';
      const synced = await cmd.execute('sync', {} as never);
      expect(synced.success).toBe(true);
      expect((synced.data as { written: number }).written).toBe(1);
      expect(String(synced.message)).toContain('LIRI_LESSON=1');
      expect(String(synced.message)).toContain('LIRI_LESSON_GLOBAL=1');

      const again = await cmd.execute('sync', {} as never);
      expect((again.data as { unchanged: number }).unchanged).toBe(1);
      expect((again.data as { written: number }).written).toBe(0);
    } finally {
      if (previous === undefined) delete process.env.LIRI_LESSON_TEAM;
      else process.env.LIRI_LESSON_TEAM = previous;
      rmSync(teamDir, { recursive: true, force: true });
    }
  });

  it('import：文件导入只落草稿；缺路径给出用法', async () => {
    const source = mkdtempSync(join(tmpdir(), 'lesson-import-'));
    const file = join(source, 'one.json');
    writeFileSync(
      file,
      JSON.stringify({
        mistake: '工具失败后继续推进',
        correction: '先定位失败原因',
      }),
      'utf-8'
    );
    const { store, cmd } = setup(scanEvents());
    try {
      const missing = await cmd.execute('import', {} as never);
      expect(missing.success).toBe(false);
      expect(String(missing.error)).toContain('/lesson import');

      // P3-9：--print 输出规范化条目，不写台账
      const printed = await cmd.execute(
        `import "${file}" --print`,
        {} as never
      );
      expect(printed.success).toBe(true);
      expect((printed.data as { print?: boolean }).print).toBe(true);
      expect(String(printed.message)).toContain('[print]');
      expect(String(printed.message)).toContain('先定位失败原因');
      expect(store.list()).toHaveLength(0);

      const badIds = await cmd.execute(`import "${file}" --ids`, {} as never);
      expect(badIds.success).toBe(false);
      expect(String(badIds.error)).toContain('--ids');

      const badMax = await cmd.execute(
        `import "${file}" --max-confidence 2`,
        {} as never
      );
      expect(badMax.success).toBe(false);
      expect(String(badMax.error)).toContain('--max-confidence');

      const missingTaskType = await cmd.execute(
        `import "${file}" --task-type`,
        {} as never
      );
      expect(missingTaskType.success).toBe(false);
      expect(String(missingTaskType.error)).toContain('--task-type');

      const filtered = await cmd.execute(
        `import "${file}" --ids missing --print`,
        {} as never
      );
      expect(filtered.success).toBe(true);
      expect(String(filtered.message)).toContain('filtered_out');

      // P3-7：dry-run 只预览、不写台账
      const preview = await cmd.execute(
        `import "${file}" --dry-run`,
        {} as never
      );
      expect(preview.success).toBe(true);
      expect((preview.data as { dryRun?: boolean }).dryRun).toBe(true);
      expect((preview.data as { imported: number }).imported).toBe(1);
      expect(String(preview.message)).toContain('[dry-run]');
      expect(store.list()).toHaveLength(0);

      const badTrigger = await cmd.execute(
        `import "${file}" --trigger nope`,
        {} as never
      );
      expect(badTrigger.success).toBe(false);
      expect(String(badTrigger.error)).toContain('--trigger 仅支持');

      const badConfidence = await cmd.execute(
        `import "${file}" --min-confidence 2`,
        {} as never
      );
      expect(badConfidence.success).toBe(false);
      expect(String(badConfidence.error)).toContain('0..1');

      const badSort = await cmd.execute(
        `import "${file}" --sort name`,
        {} as never
      );
      expect(badSort.success).toBe(false);
      expect(String(badSort.error)).toContain('--sort');

      const badOrder = await cmd.execute(
        `import "${file}" --order up`,
        {} as never
      );
      expect(badOrder.success).toBe(false);
      expect(String(badOrder.error)).toContain('--order');

      const badLimit = await cmd.execute(
        `import "${file}" --limit 0`,
        {} as never
      );
      expect(badLimit.success).toBe(false);
      expect(String(badLimit.error)).toContain('--limit');

      const limitedPrint = await cmd.execute(
        `import "${file}" --sort confidence --limit 1 --print`,
        {} as never
      );
      expect(limitedPrint.success).toBe(true);
      expect((limitedPrint.data as { print?: boolean }).print).toBe(true);
      expect(store.list()).toHaveLength(0);

      const imported = await cmd.execute(`import "${file}"`, {} as never);
      expect(imported.success).toBe(true);
      expect((imported.data as { imported: number }).imported).toBe(1);
      expect(store.list()[0].status).toBe(LESSON_DRAFT);
      expect(store.list()[0].scope).toBe('project');
      expect(store.list()[0].correction).toBe('先定位失败原因');
      expect(String(imported.message)).toContain('导入只落项目级草稿');

      // 默认重复导入不覆盖；--update 才合并
      writeFileSync(
        file,
        JSON.stringify({
          mistake: '工具失败后继续推进',
          correction: '更新后的正确做法',
        }),
        'utf-8'
      );
      const skipped = await cmd.execute(`import "${file}"`, {} as never);
      expect(skipped.success).toBe(true);
      expect((skipped.data as { existing: number }).existing).toBe(1);
      expect(store.list()[0].correction).toBe('先定位失败原因');

      const merged = await cmd.execute(
        `import "${file}" --update`,
        {} as never
      );
      expect(merged.success).toBe(true);
      expect((merged.data as { updated: number }).updated).toBe(1);
      expect(store.list()[0].correction).toBe('更新后的正确做法');
    } finally {
      rmSync(source, { recursive: true, force: true });
    }
  });

  it('export：导出生效教训为 JSON；参数冲突与缺路径给出提示', async () => {
    const { store, cmd } = setup(scanEvents());
    await cmd.execute('scan 1', {} as never);
    const id = store.list()[0].id;
    await cmd.execute(`set ${id} --correction "先读日志"`, {} as never);
    await cmd.execute(`enable ${id}`, {} as never);

    const outDir = mkdtempSync(join(tmpdir(), 'lesson-export-'));
    const file = join(outDir, 'out.json');
    try {
      const missing = await cmd.execute('export', {} as never);
      expect(missing.success).toBe(false);
      expect(String(missing.error)).toContain('/lesson export');

      const conflict = await cmd.execute(
        `export "${file}" --global --project`,
        {} as never
      );
      expect(conflict.success).toBe(false);
      expect(String(conflict.error)).toContain('不能同时使用');

      const badFormat = await cmd.execute(
        `export "${file}" --format yaml`,
        {} as never
      );
      expect(badFormat.success).toBe(false);

      const badMax = await cmd.execute(
        `export "${file}" --max-confidence 2`,
        {} as never
      );
      expect(badMax.success).toBe(false);
      expect(String(badMax.error)).toContain('--max-confidence');

      const badSort = await cmd.execute(
        `export "${file}" --sort name`,
        {} as never
      );
      expect(badSort.success).toBe(false);
      expect(String(badSort.error)).toContain('--sort');

      const badOrder = await cmd.execute(
        `export "${file}" --order up`,
        {} as never
      );
      expect(badOrder.success).toBe(false);
      expect(String(badOrder.error)).toContain('--order');

      const badLimit = await cmd.execute(
        `export "${file}" --limit 0`,
        {} as never
      );
      expect(badLimit.success).toBe(false);
      expect(String(badLimit.error)).toContain('--limit');

      const missingTool = await cmd.execute(
        `export "${file}" --tool`,
        {} as never
      );
      expect(missingTool.success).toBe(false);
      expect(String(missingTool.error)).toContain('--tool');

      // P3-6：dry-run 只预览、不落盘
      const preview = await cmd.execute(
        `export "${file}" --dry-run`,
        {} as never
      );
      expect(preview.success).toBe(true);
      expect((preview.data as { dryRun?: boolean }).dryRun).toBe(true);
      expect((preview.data as { planned?: number }).planned).toBe(1);
      expect(String(preview.message)).toContain('[dry-run]');
      expect(existsSync(file)).toBe(false);

      const badTrigger = await cmd.execute(
        `export "${file}" --trigger nope`,
        {} as never
      );
      expect(badTrigger.success).toBe(false);
      expect(String(badTrigger.error)).toContain('--trigger 仅支持');

      const badConfidence = await cmd.execute(
        `export "${file}" --min-confidence 2`,
        {} as never
      );
      expect(badConfidence.success).toBe(false);
      expect(String(badConfidence.error)).toContain('0..1');

      const exported = await cmd.execute(`export "${file}"`, {} as never);
      expect(exported.success).toBe(true);
      expect((exported.data as { written: number }).written).toBe(1);
      expect(existsSync(file)).toBe(true);
      expect(String(exported.message)).toContain('/lesson import');

      // P3-8：按 id 打印到控制台，不写文件
      const printed = await cmd.execute(
        `export --ids ${id} --print`,
        {} as never
      );
      expect(printed.success).toBe(true);
      expect((printed.data as { print?: boolean }).print).toBe(true);
      expect((printed.data as { planned?: number }).planned).toBe(1);
      expect(String(printed.message)).toContain('[print]');
      expect(String(printed.message)).toContain(id);

      const limitedPrint = await cmd.execute(
        'export --sort confidence --limit 1 --print',
        {} as never
      );
      expect(limitedPrint.success).toBe(true);
      expect((limitedPrint.data as { planned?: number }).planned).toBe(1);

      // 不存在的 id ⇒ 成功但 0 条，并给出 not_found
      const missingId = await cmd.execute(
        'export --ids missing-id --print',
        {} as never
      );
      expect(missingId.success).toBe(true);
      expect(String(missingId.message)).toContain('not_found');

      const printWithPath = await cmd.execute(
        `export "${file}" --print`,
        {} as never
      );
      expect(printWithPath.success).toBe(false);
      expect(String(printWithPath.error)).toContain('不接受文件路径');
    } finally {
      rmSync(outDir, { recursive: true, force: true });
    }
  });

  it('delete 要求完整 id；完整 id 删除成功', async () => {
    const { store, cmd } = setup(scanEvents());
    await cmd.execute('scan 1', {} as never);
    const id = store.list()[0].id;

    const prefix = await cmd.execute(`delete ${id.slice(0, 6)}`, {} as never);
    expect(prefix.success).toBe(false);
    expect(String(prefix.error)).toContain('删除需完整 id');

    const removed = await cmd.execute(`delete ${id}`, {} as never);
    expect(removed.success).toBe(true);
    expect(store.list()).toHaveLength(0);
  });
});
