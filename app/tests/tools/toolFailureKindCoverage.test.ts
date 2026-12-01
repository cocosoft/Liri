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
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { GrepTool } from '../../src/tools/GrepTool/GrepTool';
import { GlobTool } from '../../src/tools/search/GlobTool';
import { SkillViewTool } from '@openliri/tool-agent';
import { TaskUpdateStatusTool } from '@openliri/tool-task';
import { ReadProjectFileTool } from '@openliri/tool-workspace';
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
