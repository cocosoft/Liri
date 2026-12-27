/**
 * Issue #119：KnowledgeBaseWriter 对 CRLF frontmatter 的内容比较应识别“实质未变”。
 */
import { afterEach, beforeEach, describe, expect, it } from 'bun:test';
import {
  existsSync,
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
import { KnowledgeBaseWriter } from '@openliri/knowledge/KnowledgeBaseWriter';

let home: string;
let previousOverride: string | null;

beforeEach(() => {
  previousOverride = getUserDataDirOverride();
  home = mkdtempSync(join(tmpdir(), 'kb-writer-crlf-'));
  setUserDataDirOverride(home);
});

afterEach(() => {
  setUserDataDirOverride(previousOverride);
  try {
    rmSync(home, { recursive: true, force: true });
  } catch {
    // Windows 临时目录句柄释放滞后时交给系统清理
  }
});

describe('KnowledgeBaseWriter CRLF 内容比较', () => {
  it('CRLF 文档重复写入实质相同内容返回 skipped 且不生成快照', async () => {
    const knowledgeRoot = join(home, 'knowledge');
    mkdirSync(knowledgeRoot, { recursive: true });
    const writer = new KnowledgeBaseWriter();
    const target = writer.resolveEntryPath('T');
    const existing = [
      '---',
      'title: "T"',
      'category: "知识库"',
      'tags: []',
      'source: "ai-write"',
      'createdAt: "2026-01-01T00:00:00.000Z"',
      'updatedAt: "2026-01-01T00:00:00.000Z"',
      '---',
      '',
      '# T',
      '正文段落',
      '第二行',
      '',
    ].join('\r\n');
    writeFileSync(target, existing, 'utf-8');

    const result = await writer.writeEntry({
      title: 'T',
      content: '正文段落\n第二行',
      category: '知识库',
      tags: [],
      source: 'ai-write',
    });

    expect(result.success).toBe(true);
    expect(result.action).toBe('skipped');
    expect(readFileSync(target, 'utf-8')).toBe(existing);
    expect(existsSync(join(knowledgeRoot, '.knowledge-snapshots', 'T'))).toBe(
      false
    );
  });
});
