/**
 * grep 的 `searchPath` 支持**单个文件**（2026-11-29，台账观察项）
 *
 * 背景：低层 `grep()` 早有 `stat.isFile()` 分支，但失败文案写「搜索目录不存在」⇒ 模型以为
 * 只能传目录，改用 shell 反复重查。本组钉住：
 * ① 传文件路径 ⇒ 成功并命中（能力不被"目录假设"改坏）；
 * ② 传不存在的文件（父目录存在）⇒ 文案为「搜索路径不存在」+ 文件形态提示；
 * ③ 不存在的目录名 ⇒ 不追加文件提示（不误导）。
 */
import { afterAll, describe, expect, it } from 'bun:test';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import {
  GrepTool,
  buildMissingSearchPathHint,
} from '../../../src/tools/GrepTool/GrepTool';
import type { ToolUseContext } from '../../../src/tools/types/ToolUseContext';

const root = mkdtempSync(join(tmpdir(), 'grep-filepath-'));
mkdirSync(join(root, 'src'), { recursive: true });
writeFileSync(join(root, 'src', 'note.md'), 'NEEDLE_FILE_PATH\n', 'utf-8');

const ctx = { options: { cwd: root } } as unknown as ToolUseContext;

afterAll(() => {
  rmSync(root, { recursive: true, force: true });
});

describe('grep searchPath：单个文件', () => {
  it('传文件路径 ⇒ 成功且命中（低层 isFile 分支）', async () => {
    const r = await new GrepTool().execute(
      { searchPath: 'src/note.md', pattern: 'NEEDLE_FILE_PATH' },
      ctx
    );
    expect(r.success).toBe(true);
    expect((r.data as { matchCount: number }).matchCount).toBeGreaterThan(0);
  });

  it('传不存在的文件 ⇒ 「搜索路径不存在」+ 文件形态提示', async () => {
    const r = await new GrepTool().execute(
      { searchPath: 'src/missing.md', pattern: 'NEEDLE_NEVER' },
      ctx
    );
    expect(r.success).toBe(false);
    // §8（2026-12-01）：失败出口必须归类（此前事件层 failureKind 空）
    expect(r.failureKind).toBe('not_found');
    expect(String(r.error)).toContain('搜索路径不存在');
    expect(String(r.error)).toContain('单个文件');
  });

  it('形态提示只对"像文件且父目录存在"生效（不对缺目录误报）', () => {
    expect(buildMissingSearchPathHint(join(root, 'nope'))).toBeNull();
    expect(
      buildMissingSearchPathHint(join(root, 'src', 'missing.md'))
    ).toContain('单个文件');
  });
});
