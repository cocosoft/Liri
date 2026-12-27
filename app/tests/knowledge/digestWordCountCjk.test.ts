/**
 * Issue #516：摘要服务 wordCount 支持中文按字计数。
 */
import { afterEach, beforeEach, describe, expect, it } from 'bun:test';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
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
  home = mkdtempSync(join(tmpdir(), 'kb-digest-wordcount-'));
  setUserDataDirOverride(home);
  const root = join(home, 'knowledge');
  mkdirSync(root, { recursive: true });
  writeFileSync(
    join(root, 'zh.md'),
    '---\ntitle: Zh\n---\n\n中文内容测试\n',
    'utf-8'
  );
  writeFileSync(
    join(root, 'en.md'),
    '---\ntitle: En\n---\n\nhello world\n',
    'utf-8'
  );
  writeFileSync(
    join(root, 'mix.md'),
    '---\ntitle: Mix\n---\n\n中文 hello\n',
    'utf-8'
  );
});

afterEach(() => {
  setUserDataDirOverride(previousOverride);
  try {
    rmSync(home, { recursive: true, force: true });
  } catch {
    // Windows 临时目录句柄释放滞后时交给系统清理
  }
});

describe('KnowledgeDigestService wordCount 中文', () => {
  it('中文按字、英文按词、混排求和', async () => {
    const cache = await new KnowledgeDigestService().buildDigest();
    const byPath = new Map(cache.docs.map((d) => [d.path, d]));
    expect(byPath.get('zh.md')?.wordCount).toBe(6);
    expect(byPath.get('en.md')?.wordCount).toBe(2);
    expect(byPath.get('mix.md')?.wordCount).toBe(3);
  });
});
