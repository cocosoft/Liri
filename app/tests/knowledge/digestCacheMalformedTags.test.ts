/**
 * Issue #1038：摘要缓存条目缺少 tags 时应视为损坏并重建，而非查询抛 TypeError。
 */
import { afterEach, beforeEach, describe, expect, it } from 'bun:test';
import {
  mkdirSync,
  mkdtempSync,
  rmSync,
  statSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  getUserDataDirOverride,
  setUserDataDirOverride,
} from '@openliri/infra/environment';
import { KnowledgeDigestService } from '@openliri/knowledge/KnowledgeDigestService';

let home: string;
let previousOverride: string | null;

beforeEach(() => {
  previousOverride = getUserDataDirOverride();
  home = mkdtempSync(join(tmpdir(), 'kb-digest-malformed-'));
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

describe('摘要缓存结构校验', () => {
  it('缓存条目缺少 tags 时重建且 searchDigest 不抛错', async () => {
    const knowledgeDir = join(home, 'knowledge');
    const cacheDir = join(knowledgeDir, '.knowledge-cache');
    mkdirSync(cacheDir, { recursive: true });
    const docPath = join(knowledgeDir, 'a.md');
    writeFileSync(docPath, '---\ntitle: A\n---\n\nalpha content', 'utf-8');
    const lastModified = statSync(docPath).mtime.toISOString();
    writeFileSync(
      join(cacheDir, 'digest.json'),
      JSON.stringify({
        version: 1,
        updatedAt: new Date().toISOString(),
        docs: [
          {
            path: 'a.md',
            title: 'A',
            summary: 'alpha',
            category: '知识库',
            wordCount: 1,
            lastModified,
            lineCount: 2,
          },
        ],
      }),
      'utf-8'
    );

    const svc = new KnowledgeDigestService();
    const results = await svc.searchDigest('alpha');
    expect(results).toHaveLength(1);
    expect(results[0]?.path.replace(/\\/g, '/')).toBe('a.md');
  });
});
