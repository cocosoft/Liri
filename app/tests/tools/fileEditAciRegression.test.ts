/**
 * #1617 file_edit ACI 回归：
 * - 成功路径返回规范绝对路径（相对路径按会话 cwd 解析）；
 * - 并发编辑（外部改动 mtime）能力归因 file_changed 且不覆盖；
 * - 被截断/畸形 patch 结构化失败且文件不变；
 * - 越界写路径在权限层 pathBoundary 判定可命中（file_edit 口径）。
 */
import { afterAll, describe, expect, it } from 'bun:test';
import {
  mkdtempSync,
  readFileSync,
  rmSync,
  statSync,
  utimesSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { FileEditTool } from '@openliri/tool-workspace';
import { FileStateCache } from '@openliri/infra/utils/fileStateCache';
import { evaluateOutOfWorkspaceWrite } from '@openliri/infra/permission/guards/pathBoundary';
import type { ToolUseContext } from '../../src/tools/types/ToolUseContext';

const dir = mkdtempSync(join(tmpdir(), 'file-edit-aci-'));
const tool = new FileEditTool();

afterAll(() => {
  rmSync(dir, { recursive: true, force: true });
});

function ctx(cache?: FileStateCache): ToolUseContext {
  return {
    sessionId: 'file-edit-aci',
    options: { cwd: dir },
    readFileState: cache,
  } as unknown as ToolUseContext;
}

function markRead(cache: FileStateCache, abs: string): void {
  cache.set(abs, {
    content: readFileSync(abs, 'utf-8'),
    timestamp: Date.now(),
    offset: undefined,
    limit: undefined,
    mtimeMs: statSync(abs).mtimeMs,
  });
}

describe('#1617 file_edit 路径与并发回归', () => {
  it('相对 path 按 cwd 解析并返回规范绝对路径', async () => {
    const name = 'relative-target.txt';
    writeFileSync(join(dir, name), 'old\n', 'utf-8');
    const result = await tool.execute(
      { file_path: name, old_string: 'old', new_string: 'new' },
      ctx()
    );
    expect(result.success).not.toBe(false);
    const data = result.data as { filePath?: string };
    expect(data.filePath).toBe(resolve(dir, name));
    expect(readFileSync(join(dir, name), 'utf-8')).toBe('new\n');
  });

  it('外部并发修改（mtime 变化）⇒ 拒绝且 failureKind=file_changed，不覆盖外部内容', async () => {
    const name = 'concurrent.txt';
    const abs = join(dir, name);
    writeFileSync(abs, 'base\n', 'utf-8');
    const cache = new FileStateCache(50, 25 * 1024 * 1024);
    markRead(cache, abs);

    writeFileSync(abs, 'external-change\n', 'utf-8');
    const future = new Date(Date.now() + 5000);
    utimesSync(abs, future, future);

    const result = await tool.execute(
      { file_path: name, old_string: 'base', new_string: 'mine' },
      ctx(cache)
    );
    expect(result.success).toBe(false);
    expect(result.failureKind).toBe('file_changed');
    expect(readFileSync(abs, 'utf-8')).toBe('external-change\n');
  });

  it('被截断的 patch（hunk 行数不足）⇒ 结构化失败且文件不变', async () => {
    const name = 'truncated.txt';
    writeFileSync(join(dir, name), 'a\nb\nc\n', 'utf-8');
    const result = await tool.execute(
      {
        file_path: name,
        // 声明替换 2 行，但只给了 1 行；模拟传输截断
        patch: '@@ -1,2 +1,2 @@\n-a\n',
      },
      ctx()
    );
    expect(result.success).toBe(false);
    expect(result.failureKind).toBe('tool_error');
    expect(String(result.error ?? result.data)).toMatch(/hunk|截断|长度|行/);
    expect(readFileSync(join(dir, name), 'utf-8')).toBe('a\nb\nc\n');
  });

  it('越界写：工作区外路径触发权限层 pathBoundary（file_edit 与 file_write 同口径）', () => {
    const roots = [dir];
    const outside = join(dir, '..', 'outside-issue1617.txt');
    expect(
      evaluateOutOfWorkspaceWrite('file_edit', { file_path: outside }, roots)
    ).not.toBeNull();
    expect(
      evaluateOutOfWorkspaceWrite(
        'file_edit',
        { file_path: join(dir, 'inside.txt') },
        roots
      )
    ).toBeNull();
  });
});
