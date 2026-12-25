/**
 * Writer 默认去重接线回归（P2-06）
 */
import { describe, it, expect, beforeEach, afterEach } from 'bun:test';
import { existsSync, mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { KnowledgeBaseWriter } from '@openliri/knowledge/KnowledgeBaseWriter';

let baseDir: string;

beforeEach(() => {
  baseDir = mkdtempSync(join(tmpdir(), 'kb-writer-dedup-'));
});

afterEach(() => {
  rmSync(baseDir, { recursive: true, force: true });
});

describe('KnowledgeBaseWriter 默认去重', () => {
  it('不同标题写入相同正文时跳过并指向已有文档', async () => {
    const writer = new KnowledgeBaseWriter(baseDir);
    const first = await writer.writeEntry({
      title: '文档A',
      content: '相同正文内容',
      category: 'test',
      tags: [],
      source: 'manual',
    });
    expect(first.action).toBe('created');

    const second = await writer.writeEntry({
      title: '文档B',
      content: '相同正文内容',
      category: 'test',
      tags: [],
      source: 'manual',
    });

    expect(second.success).toBe(false);
    expect(second.action).toBe('skipped');
    expect(second.error).toContain('文档A');
    expect(existsSync(join(baseDir, '文档B.md'))).toBe(false);
  });
});
