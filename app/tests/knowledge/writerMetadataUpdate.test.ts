/**
 * Issue #399：正文未变但元数据变化时 Writer 不应误判 skipped。
 */
import { afterEach, beforeEach, describe, expect, it } from 'bun:test';
import { mkdtempSync, readFileSync, rmSync, unlinkSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { parseKnowledgeFrontmatter } from '@openliri/knowledge/frontmatter';
import { KnowledgeBaseWriter } from '@openliri/knowledge/KnowledgeBaseWriter';

let baseDir: string;

beforeEach(() => {
  baseDir = mkdtempSync(join(tmpdir(), 'kb-writer-meta-'));
});

afterEach(() => {
  try {
    rmSync(baseDir, { recursive: true, force: true });
  } catch {
    // Windows 临时目录句柄释放滞后时交给系统清理
  }
});

describe('KnowledgeBaseWriter 元数据更新', () => {
  it('正文相同但 category/tags/source 变化时更新文件', async () => {
    const writer = new KnowledgeBaseWriter(baseDir);
    const first = await writer.writeEntry({
      title: 'Doc',
      content: 'same body',
      category: 'A',
      tags: ['t1'],
      source: 'manual',
    });
    expect(first.action).toBe('created');

    const second = await writer.writeEntry({
      title: 'Doc',
      content: 'same body',
      category: 'B',
      tags: ['t2'],
      source: 'upload',
    });
    expect(second.action).toBe('updated');
    const parsed = parseKnowledgeFrontmatter(
      readFileSync(join(baseDir, 'Doc.md'), 'utf-8')
    );
    expect(parsed.frontmatter.category).toBe('B');
    expect(parsed.frontmatter.source).toBe('upload');
    expect(parsed.frontmatter.tags).toContain('t2');
    expect(parsed.frontmatter.tags).not.toContain('t1');

    const third = await writer.writeEntry({
      title: 'Doc',
      content: 'same body',
      category: 'B',
      tags: ['t2'],
      source: 'upload',
    });
    expect(third.action).toBe('skipped');
    // 清理 snapshots 之外的无关文件不影响断言
    try {
      unlinkSync(join(baseDir, 'Doc.md'));
    } catch {
      // 忽略清理失败
    }
  });
});
