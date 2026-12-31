/**
 * grep 重复短路缓存：**写入后必须失效**（2026-10-31）
 *
 * 背景：`GrepTool` 对同一搜索键有 60s 短路（防空转），命中时回**上次的真实结果**并置
 * `skipped: true`，正文还会提示"请基于上次结果直接交付／确需继续搜索请换 pattern"。
 * 但缓存**不随写入失效** ⇒「写前搜 0 命中 → 写文件 → 写后同 pattern 复查」会拿到
 * **写前的陈旧零命中**，模型据此误判"没写成功 / 内容不存在"。
 *
 * 口径：`file_write` / `file_edit` 成功后清空短路缓存（写入是"结果已改变"的确定信号）。
 */
import { afterAll, describe, expect, it } from 'bun:test';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { GrepTool } from '@openliri/tool-workspace';
import { FileWriteTool } from '@openliri/tool-workspace';
import type { ToolUseContext } from '../../src/tools/types/ToolUseContext';

const dir = mkdtempSync(join(tmpdir(), 'grep-cache-invalidation-'));
const ctx = { options: { cwd: dir } } as unknown as ToolUseContext;

afterAll(() => {
  rmSync(dir, { recursive: true, force: true });
});

describe('grep 重复短路缓存：写入后必须失效', () => {
  it('file_write 之后同 pattern 复查不再返回写前的陈旧结果', async () => {
    const grep = new GrepTool();
    const args = {
      pattern: 'NEEDLE_CACHE_INVALIDATE',
      searchPath: '.',
      outputMode: 'content',
    };

    const first = await grep.execute(args, ctx);
    expect((first.data as { matchCount: number }).matchCount).toBe(0);

    const written = await new FileWriteTool().execute(
      { file_path: 'note.txt', content: 'NEEDLE_CACHE_INVALIDATE\n' },
      ctx
    );
    expect(written.success).not.toBe(false);

    const second = await grep.execute(args, ctx);
    const data = second.data as { matchCount: number; skipped: boolean };
    expect(data.skipped).toBe(false);
    expect(data.matchCount).toBeGreaterThan(0);
  });

  it('#2747 外部进程变更（mtime 变化）后不返回陈旧缓存', async () => {
    const grep = new GrepTool();
    const args = {
      pattern: 'NEEDLE_EXTERNAL_CHANGE',
      searchPath: '.',
      outputMode: 'content',
    };
    const first = await grep.execute(args, ctx);
    expect((first.data as { matchCount: number }).matchCount).toBe(0);

    // 模拟 bash / 外部编辑器写盘：直接写文件（不经 FileWriteTool 失效钩子）
    writeFileSync(join(dir, 'external.txt'), 'NEEDLE_EXTERNAL_CHANGE\n');
    await new Promise((resolve) => setTimeout(resolve, 20));

    const second = await grep.execute(args, ctx);
    const data = second.data as { matchCount: number; skipped: boolean };
    expect(data.skipped).toBe(false);
    expect(data.matchCount).toBeGreaterThan(0);
  });

  it('#2747 不同 session 不共享重复搜索缓存', async () => {
    const grep = new GrepTool();
    const args = {
      pattern: 'needle_dup_token',
      searchPath: dir,
      outputMode: 'content',
    };
    const ctxA = {
      options: { cwd: dir },
      sessionId: 'session-a-2747',
    } as unknown as ToolUseContext;
    const ctxB = {
      options: { cwd: dir },
      sessionId: 'session-b-2747',
    } as unknown as ToolUseContext;
    const first = await grep.execute(args, ctxA);
    const second = await grep.execute(args, ctxB);
    expect((first.data as { skipped: boolean }).skipped).toBe(false);
    expect((second.data as { skipped: boolean }).skipped).toBe(false);
  });
});
