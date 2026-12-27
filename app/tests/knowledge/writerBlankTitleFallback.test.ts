/**
 * Issue #1272：KnowledgeBaseWriter 空白标题回退默认名，不写 .md 隐藏文件。
 */
import { afterEach, beforeEach, describe, expect, it } from 'bun:test';
import { existsSync, mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { KnowledgeBaseWriter } from '@openliri/knowledge/KnowledgeBaseWriter';

let baseDir: string;

beforeEach(() => {
  baseDir = mkdtempSync(join(tmpdir(), 'kb-writer-blank-title-'));
});

afterEach(() => {
  try {
    rmSync(baseDir, { recursive: true, force: true });
  } catch {
    // Windows 临时目录句柄释放滞后时交给系统清理
  }
});

describe('KnowledgeBaseWriter 空白标题回退', () => {
  it('空白 title 生成默认文档而非 .md 隐藏文件；正常标题不回归', async () => {
    const writer = new KnowledgeBaseWriter(baseDir, undefined, 3);
    const fileName = `${'未命名文档'}.md`;
    const r = await writer.writeEntry({
      title: '   ',
      content: 'body',
      category: 'c',
      tags: [],
      source: 'manual',
    });
    expect(r.success).toBe(true);
    const expectedPath = join(baseDir, fileName);
    expect(r.filePath).toBe(expectedPath);
    expect(writer.resolveEntryPath('   ')).toBe(expectedPath);
    expect(existsSync(expectedPath)).toBe(true);
    expect(existsSync(join(baseDir, '.md'))).toBe(false);

    const r2 = await writer.writeEntry({
      title: '   ',
      content: 'body2',
      category: 'c',
      tags: [],
      source: 'manual',
    });
    expect(r2.success).toBe(true);
    expect(r2.filePath).toBe(expectedPath);
    expect(await writer.listSnapshots('   ')).toHaveLength(1);

    const ok = await writer.writeEntry({
      title: 'Doc',
      content: 'body',
      category: 'c',
      tags: [],
      source: 'manual',
    });
    expect(ok.success).toBe(true);
    expect(existsSync(join(baseDir, 'Doc.md'))).toBe(true);
  });
});
