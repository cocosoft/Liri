/**
 * Issue #666：摘要服务与 FileDocsProvider 应大小写不敏感跳过 raw 目录。
 */
import { afterEach, beforeEach, describe, expect, it } from 'bun:test';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  getUserDataDirOverride,
  setUserDataDirOverride,
} from '@openliri/infra/environment';
import { FileDocsProvider } from '@openliri/docs/FileDocsProvider';
import { KnowledgeDigestService } from '@openliri/knowledge/KnowledgeDigestService';

let home: string;
let previousOverride: string | null;

beforeEach(() => {
  previousOverride = getUserDataDirOverride();
  home = mkdtempSync(join(tmpdir(), 'kb-raw-case-'));
  setUserDataDirOverride(home);
  const root = join(home, 'knowledge');
  mkdirSync(join(root, 'RAW'), { recursive: true });
  writeFileSync(join(root, 'a.md'), '# A', 'utf-8');
  writeFileSync(join(root, 'RAW', 'x.md'), '# X', 'utf-8');
});

afterEach(() => {
  setUserDataDirOverride(previousOverride);
  try {
    rmSync(home, { recursive: true, force: true });
  } catch {
    // Windows 临时目录句柄释放滞后时交给系统清理
  }
});

describe('RAW 目录大小写过滤', () => {
  it('digest 与 FileDocsProvider 均跳过 RAW 目录', async () => {
    const cache = await new KnowledgeDigestService().buildDigest();
    expect(cache.docs.map((d) => d.path)).toEqual(['a.md']);

    const provider = new FileDocsProvider(join(home, 'knowledge'));
    const entries = await provider.buildIndex();
    expect(entries.map((e) => e.relativePath)).toEqual(['a.md']);
  });
});
