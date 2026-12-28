/**
 * 运行时工具面 profile（C2，2026-11-21；治理方案 v3 §14.1 / §14.6）
 *
 * 断言三档语义：
 * - `minimal`：恒定核心面（9 项，平台 shell 二选一），跳过任务裁剪与恒集；
 * - `standard`：与未配置 profile 时**逐字等价**（零行为变更）；
 * - `full`：只放开默认披露收窄，任务类别白名单仍生效。
 *
 * ⚠️ 不读真实 `settings.toolSurface`（那会依赖本机 config.json）：档位一律经入参注入；
 * `readToolSurfaceProfile` 的解析口径由 `normalizeToolSurfaceProfile` 直接覆盖。
 */
import { describe, expect, it } from 'bun:test';

import {
  DEFAULT_TOOL_SURFACE_PROFILE,
  getCoreToolNames,
  getLeanToolNames,
  LEAN_RESIDENT_EXTRA_TOOLS,
  normalizeToolSurfaceProfile,
} from '../../src/tools/toolSurfaceProfile';
import {
  selectToolsForTurn,
  type ToolSelectionInput,
} from '../../src/chat/orchestrator/streamMessageToolSelection';
import { resolveToolVisibilityReport } from '../../src/tools/toolVisibilityReport';
import type { ToolDefinition } from '@modules/ai';

const def = (name: string): ToolDefinition => ({
  type: 'function',
  function: { name, description: '', parameters: {} },
});

/** 覆盖三档差异所需的代表性工具面（顺序即断言口径） */
const ALL_TOOLS = [
  'bash',
  'powershell',
  'file_read',
  'file_write',
  'file_edit',
  'grep',
  'glob',
  'ask_user_question',
  'todo_write',
  'tool_search',
  'agent',
  'image_generate',
  'read_project_file',
  'web_fetch',
].map(def);

function selectNames(extra: Partial<ToolSelectionInput> = {}): string[] {
  return selectToolsForTurn({
    tools: ALL_TOOLS,
    explicitTaskType: 'chat',
    lastUserText: '',
    hasImages: false,
    ...extra,
  }).tools.map((t) => t.function.name);
}

describe('toolSurfaceProfile：解析与 L0 核心集', () => {
  it('非法 / 缺失 ⇒ standard（默认档，零行为变更）', () => {
    expect(DEFAULT_TOOL_SURFACE_PROFILE).toBe('standard');
    expect(normalizeToolSurfaceProfile(undefined)).toBe('standard');
    expect(normalizeToolSurfaceProfile({})).toBe('standard');
    expect(normalizeToolSurfaceProfile('bogus')).toBe('standard');
    expect(normalizeToolSurfaceProfile({ profile: 42 })).toBe('standard');
  });

  it('合法取值（字符串 / 对象两种形态）原样解析', () => {
    expect(normalizeToolSurfaceProfile('minimal')).toBe('minimal');
    expect(normalizeToolSurfaceProfile('lean')).toBe('lean');
    expect(normalizeToolSurfaceProfile('full')).toBe('full');
    expect(normalizeToolSurfaceProfile({ profile: 'full' })).toBe('full');
    expect(normalizeToolSurfaceProfile({ profile: 'lean' })).toBe('lean');
  });

  it('L0 恰好 9 项，且平台 shell 二选一（含 tool_search）', () => {
    const unix = getCoreToolNames('linux');
    expect(unix).toHaveLength(9);
    expect(unix).toContain('bash');
    expect(unix).not.toContain('powershell');
    expect(unix).toContain('tool_search');
    expect(unix).toContain('todo_write');

    const win = getCoreToolNames('win32');
    expect(win).toHaveLength(9);
    expect(win).toContain('powershell');
    expect(win).not.toContain('bash');

    // 平台二选一后集合其余 8 项一致
    expect([...win].filter((n) => n !== 'powershell').sort()).toEqual(
      [...unix].filter((n) => n !== 'bash').sort()
    );
  });

  it('P1-2 lean 常驻名单 = L0 核心 ∪ 任务/记忆/技能扩展（平台 shell 仍二选一）', () => {
    const unix = getLeanToolNames('linux');
    const win = getLeanToolNames('win32');
    expect(LEAN_RESIDENT_EXTRA_TOOLS).toEqual([
      'skill',
      'task_list',
      'task_output',
      'task_stop',
      'recall_memory',
    ]);
    expect(unix).toHaveLength(getCoreToolNames('linux').length + 5);
    expect(win).toHaveLength(getCoreToolNames('win32').length + 5);
    expect(unix).toContain('bash');
    expect(unix).not.toContain('powershell');
    expect(win).toContain('powershell');
    expect(win).not.toContain('bash');
    for (const name of [
      ...LEAN_RESIDENT_EXTRA_TOOLS,
      'tool_search',
      'todo_write',
    ]) {
      expect(unix).toContain(name);
      expect(win).toContain(name);
    }
    // 长尾域不常驻
    for (const excluded of [
      'image_generate',
      'video',
      'knowledge_save',
      'team_create',
      'channel',
      'web_search',
    ]) {
      expect(unix).not.toContain(excluded);
    }
  });
});

describe('selectToolsForTurn：三档工具面', () => {
  it('minimal ⇒ 只保留核心（不含 agent / 媒体 / 默认披露之外的工具）', () => {
    const names = selectNames({ surface: 'minimal' });
    const core = new Set(getCoreToolNames());
    expect(names).toEqual(
      ALL_TOOLS.map((t) => t.function.name).filter((n) => core.has(n))
    );
    expect(names).not.toContain('agent');
    expect(names).not.toContain('image_generate');
    expect(names).not.toContain('read_project_file');
  });

  it('minimal 下 `tool_search` 已发现的工具可拉入（L2 可达性）', () => {
    const names = selectNames({
      surface: 'minimal',
      discoveredToolNames: ['image_generate'],
    });
    expect(names).toContain('image_generate');
  });

  it('minimal 下用户 `on` 覆写仍可拉入（显式意图优先）', () => {
    const names = selectNames({
      surface: 'minimal',
      overrides: { image_generate: 'on' },
    });
    expect(names).toContain('image_generate');
  });

  it('standard 与"未配置 profile"逐字等价', () => {
    expect(selectNames({ surface: 'standard' })).toEqual(selectNames());
  });

  it('full ⇒ 放开默认披露收窄，但任务类别白名单仍生效', () => {
    const standard = selectNames({ surface: 'standard' });
    const full = selectNames({ surface: 'full' });
    // 默认披露之外但类别允许（file_read）⇒ standard 裁掉、full 保留
    expect(standard).not.toContain('read_project_file');
    expect(full).toContain('read_project_file');
    // 类别不允许（image 不在 chat 白名单）⇒ full 也不含
    expect(full).not.toContain('image_generate');
  });

  it('重放（forcedVisibleTools）优先于 profile（快照可复现）', () => {
    const names = selectNames({
      surface: 'minimal',
      forcedVisibleTools: ['image_generate'],
    });
    expect(names).toEqual(['image_generate']);
  });
});

describe('selectToolsForTurn：P1-2 lean 工具面', () => {
  const LEAN_TOOLS = [
    'bash',
    'powershell',
    'file_read',
    'file_write',
    'file_edit',
    'grep',
    'glob',
    'ask_user_question',
    'todo_write',
    'tool_search',
    'skill',
    'task_list',
    'task_output',
    'task_stop',
    'recall_memory',
    'agent',
    'image_generate',
    'image_analysis',
    'video',
    'knowledge_save',
    'read_project_file',
    'web_fetch',
  ].map(def);

  function leanNames(extra: Partial<ToolSelectionInput> = {}): string[] {
    return selectToolsForTurn({
      tools: LEAN_TOOLS,
      explicitTaskType: 'coding',
      lastUserText: '',
      hasImages: false,
      surface: 'lean',
      ...extra,
    }).tools.map((t) => t.function.name);
  }

  it('只保留核心 + 任务/记忆/技能；coding 面不再带出长尾域', () => {
    const names = leanNames();
    const expected = LEAN_TOOLS.map((t) => t.function.name).filter((n) =>
      getLeanToolNames().includes(n)
    );
    expect(names).toEqual(expected);
    expect(names).toContain('file_read');
    expect(names).toContain('skill');
    expect(names).toContain('task_list');
    expect(names).toContain('recall_memory');
    expect(names).not.toContain('agent');
    expect(names).not.toContain('image_generate');
    expect(names).not.toContain('video');
    expect(names).not.toContain('knowledge_save');
    expect(names).not.toContain('read_project_file');
    expect(names).not.toContain('web_fetch');
  });

  it('受能力包开关约束：knowledge 包关闭 ⇒ recall_memory 不常驻', () => {
    const prev = process.env.FEATURE_TOOL_PACK_KNOWLEDGE;
    process.env.FEATURE_TOOL_PACK_KNOWLEDGE = 'false';
    try {
      expect(leanNames()).not.toContain('recall_memory');
    } finally {
      if (prev === undefined) delete process.env.FEATURE_TOOL_PACK_KNOWLEDGE;
      else process.env.FEATURE_TOOL_PACK_KNOWLEDGE = prev;
    }
  });

  it('不误伤显式能力：带图 / 生图意图追加 image 类（含 image_analysis / image_generate）', () => {
    const withImages = leanNames({ hasImages: true });
    expect(withImages).toContain('image_analysis');
    expect(withImages).toContain('image_generate');
    // 画像外的长尾域仍不常驻
    expect(withImages).not.toContain('video');

    const withIntent = leanNames({
      hasImages: false,
      lastUserText: '请据此写一段故事，并附上图片。',
    });
    expect(withIntent).toContain('image_generate');
    expect(withIntent).toContain('image_analysis');
  });

  it('profile 追加类别保持生效（media ⇒ image/video 类可见）', () => {
    const names = leanNames({ profile: ['media'] });
    expect(names).toContain('image_generate');
    expect(names).toContain('video');
  });

  it('已发现工具按 discoveredToolNames 补回；用户 on 覆写仍优先；off 可移除', () => {
    const discovered = leanNames({ discoveredToolNames: ['video'] });
    expect(discovered).toContain('video');

    const turnedOn = leanNames({ overrides: { video: 'on' } });
    expect(turnedOn).toContain('video');

    const turnedOff = leanNames({ overrides: { file_read: 'off' } });
    expect(turnedOff).not.toContain('file_read');
  });

  it('重放（forcedVisibleTools）优先于 lean 档（快照可复现，不叠覆写/发现）', () => {
    const names = leanNames({
      forcedVisibleTools: ['image_generate'],
      overrides: { video: 'on' },
      discoveredToolNames: ['video'],
    });
    expect(names).toEqual(['image_generate']);
  });

  it('可见性报表与 lean 真实下发面同源（常驻可见 / 长尾给 not-in-lean-surface）', () => {
    const report = resolveToolVisibilityReport({ surface: 'lean' });
    const byName = new Map(report.map((r) => [r.name, r]));
    expect(byName.get('file_read')?.visibleByDefault).toBe(true);
    expect(byName.get('skill')?.visibleByDefault).toBe(true);
    expect(byName.get('task_list')?.visibleByDefault).toBe(true);
    expect(byName.get('image_generate')?.visibleByDefault).toBe(false);
    expect(byName.get('image_generate')?.reasons).toContain(
      'not-in-lean-surface'
    );
    expect(byName.get('agent')?.visibleByDefault).toBe(false);
    expect(byName.get('agent')?.reasons).toContain('not-in-lean-surface');

    const withImage = resolveToolVisibilityReport({
      surface: 'lean',
      extraCategories: ['image'],
    });
    expect(
      withImage.find((r) => r.name === 'image_generate')?.visibleByDefault
    ).toBe(true);
  });
});
