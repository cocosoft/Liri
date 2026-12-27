/**
 * Issue #317：KnowledgeBaseWriter 更新文档时保留原 createdAt。
 */
import { afterEach, beforeEach, describe, expect, it } from 'bun:test';
import {
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  getUserDataDirOverride,
  setUserDataDirOverride,
} from '@openliri/infra/environment';
import { parseKnowledgeFrontmatter } from '@openliri/knowledge/frontmatter';
import { KnowledgeBaseWriter } from '@openliri/knowledge/KnowledgeBaseWriter';

let home: string;
let previousOverride: string | null;

beforeEach(() => {
  previousOverride = getUserDataDirOverride();
  home = mkdtempSync(join(tmpdir(), 'kb-writer-createdat-'));
  setUserDataDirOverride(home);
  mkdirSync(join(home, 'knowledge'), { recursive: true });
});

afterEach(() => {
  setUserDataDirOverride(previousOverride);
  try {
    rmSync(home, { recursive: true, force: true });
  } catch {
    // Windows 临时目录句柄释放滞后时交给系统清理
  }
});

describe('KnowledgeBaseWriter createdAt 保留', () => {
  it('更新正文保留原 createdAt 并刷新 updatedAt', async () => {
    const writer = new KnowledgeBaseWriter();
    const target = writer.resolveEntryPath('Doc');
    writeFileSync(
      target,
      [
        '---',
        'title: "Doc"',
        'category: "知识库"',
        'tags: []',
        'source: "manual"',
        'createdAt: "2026-01-01T00:00:00.000Z"',
        'updatedAt: "2026-01-01T00:00:00.000Z"',
        '---',
        '',
        '# Doc',
        'old body',
        '',
      ].join('\n'),
      'utf-8'
    );

    const result = await writer.writeEntry({
      title: 'Doc',
      content: 'new body',
      category: '知识库',
      tags: [],
      source: 'manual',
    });
    expect(result.action).toBe('updated');
    const fm = parseKnowledgeFrontmatter(
      readFileSync(target, 'utf-8')
    ).frontmatter;
    expect(fm.createdAt).toBe('2026-01-01T00:00:00.000Z');
    expect(fm.updatedAt).not.toBe('2026-01-01T00:00:00.000Z');
  });
});
