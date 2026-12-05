// MIT License
// Copyright (c) 2026 190615273@qq.com

/**
 * 工具失败归因覆盖面（INV-EC-O2，2026-12-01 §8 复查）
 *
 * 背景：全量会话复扫发现 463 条 `isError=true` 但 `failureKind` 空，集中在
 * bash / powershell 之外的普通工具。本片锁住六个工具的关键失败出口：
 *  - 「目标不存在」⇒ `not_found`（事实性回答，不置 isError）；
 *  - 「参数/守卫/执行失败」⇒ `tool_error`。
 *
 * 只断言结构化字段，不解析文案（CS02）。
 */
import { afterAll, describe, expect, it } from 'bun:test';
import { mkdtempSync, rmSync } from 'node:fs';
import { homedir, tmpdir } from 'node:os';
import { join } from 'node:path';

import { GrepTool } from '../../src/tools/GrepTool/GrepTool';
import { GlobTool } from '../../src/tools/search/GlobTool';
import { SkillViewTool, buildSkillNotFoundMessage } from '@openliri/tool-agent';
import { TaskUpdateStatusTool } from '@openliri/tool-task';
import { ReadProjectFileTool } from '@openliri/tool-workspace';
import { CanvasTool, createImageConvertTool } from '@openliri/tool-media';
import { PDFTool } from '@openliri/tool-office';
import { BrowserVisionTool } from '@openliri/tool-browser';
import { ToolDefinitionAdapter } from '../../src/tools/utils/ToolDefinitionAdapter';
import type { ToolExecutionResult } from '../../src/tools/types/ToolTypes';
import type { ToolUseContext } from '../../src/tools/types/ToolUseContext';

const dir = mkdtempSync(join(tmpdir(), 'tool-failure-kind-'));
const ctx = { options: { cwd: dir } } as unknown as ToolUseContext;

afterAll(() => {
  rmSync(dir, { recursive: true, force: true });
});

describe('失败出口归类（§8）', () => {
  it('grep：搜索路径不存在 ⇒ not_found', async () => {
    const r = await new GrepTool().execute(
      { searchPath: 'no-such-dir', pattern: 'NEEDLE' },
      ctx
    );
    expect(r.failureKind).toBe('not_found');
    expect(String(r.error)).toContain('搜索路径不存在');
  });

  it('glob：搜索目录不存在 ⇒ not_found；模式无效 ⇒ tool_error', async () => {
    const missing = await new GlobTool().execute(
      { path: 'no-such-dir', pattern: '*.*' },
      ctx
    );
    expect(missing.failureKind).toBe('not_found');
    expect(String(missing.error)).toContain('搜索目录不存在');

    const invalid = await new GlobTool().execute(
      { path: '.', pattern: 'a[' },
      ctx
    );
    expect(invalid.failureKind).toBe('tool_error');
    expect(String(invalid.error)).toBeTruthy();
  });

  it('skill_view：技能不存在 ⇒ not_found', async () => {
    const r = await new SkillViewTool().execute(
      { name: '__no_such_skill__' },
      ctx
    );
    expect(r.failureKind).toBe('not_found');
    // 2026-12-05：错误里必须给出可自纠的指引（可用技能名或 skills_list）
    expect(String(r.error)).toMatch(/可用技能|skills_list/);
  });

  it('skill_view：not-found 文案内联可用技能名（免去一次 op=list 往返）', () => {
    const withNames = buildSkillNotFoundMessage('stuck', ['batch', 'stuck']);
    expect(withNames).toContain("Skill 'stuck' not found");
    expect(withNames).toContain('可用技能：batch、stuck');

    const empty = buildSkillNotFoundMessage('stuck', []);
    expect(empty).toContain('可用 skills_list 查看可用技能');
  });

  it('update_task_status：任务不存在 ⇒ not_found', async () => {
    const r = await new TaskUpdateStatusTool().execute(
      { task_id: '__no_such_task__', status: 'pending' },
      ctx
    );
    expect(r.failureKind).toBe('not_found');
  });

  it('read_project_file：项目不存在 ⇒ not_found', async () => {
    const r = await ReadProjectFileTool.create().execute(
      { projectId: '__no_such_project__', relativePath: 'a.md' },
      ctx
    );
    expect(r.failureKind).toBe('not_found');
  });
});

/**
 * §8.7（2026-12-01）：插件式 `ToolDefinition` 工具的失败出口。
 *
 * 这些工具此前只回 `{success,error}`，且经 `ToolDefinitionAdapter.mapExecutionResult`
 * 映射时分类必被丢弃 ⇒ 事件层空归因。本组锁住「工具声明分类 + 适配器透传」两端。
 */
describe('插件式工具失败出口（§8.7）', () => {
  it('canvas：尺寸非法 ⇒ tool_error；导入路径越界 ⇒ workspace_escape', async () => {
    const invalidSize = await new CanvasTool().execute(
      { action: 'create', width: 0, height: 0 },
      ctx
    );
    expect(invalidSize.failureKind).toBe('tool_error');

    const escape = await new CanvasTool().execute(
      {
        action: 'import',
        elements: [
          { type: 'image', x: 0, y: 0, src: join(homedir(), 'x.png') },
        ],
      },
      ctx
    );
    expect(escape.failureKind).toBe('workspace_escape');
  });

  it('pdf：能力缺失优先于参数校验 ⇒ env_unavailable（不再误导为补 filepath）', async () => {
    const missing = await new PDFTool().execute({ action: 'info' }, ctx);
    expect(missing.failureKind).toBe('env_unavailable');
    expect(String(missing.error)).toContain('file_read');

    const unavailable = await new PDFTool().execute(
      { action: 'extract', filepath: 'a.pdf' },
      ctx
    );
    expect(unavailable.failureKind).toBe('env_unavailable');
  });

  it('browser_vision：无可用截图 ⇒ env_unavailable', async () => {
    const driver = {
      execute: async () => ({
        success: false as const,
        action: 'screenshot',
        error: 'browser closed',
        durationMs: 1,
      }),
    };
    const tool = new BrowserVisionTool(() => driver);
    const r = await tool.execute({}, ctx);
    expect(r.failureKind).toBe('env_unavailable');
  });

  it('media_image_convert：路径越界 ⇒ workspace_escape', async () => {
    const convert = createImageConvertTool();
    const r = await convert.execute(
      {
        input: join(homedir(), 'outside.png'),
        output: join(homedir(), 'outside.jpg'),
        format: 'jpeg',
      },
      ctx as unknown as Parameters<typeof convert.execute>[1]
    );
    expect(r.failureKind).toBe('workspace_escape');
  });

  it('mapExecutionResult：透传插件声明的 failureKind', async () => {
    const now = Date.now();
    const adapter = new ToolDefinitionAdapter(
      { name: 'fake_plugin_tool', description: 'fake' },
      async () =>
        ({
          success: false,
          error: 'not today',
          failureKind: 'not_found',
          executionTime: 1,
          startTime: new Date(now),
          endTime: new Date(now),
          stats: {},
          logs: [],
        }) satisfies ToolExecutionResult
    );

    const r = await adapter.execute({}, ctx);
    expect(r.success).toBe(false);
    expect(r.failureKind).toBe('not_found');
  });
});
