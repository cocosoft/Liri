/**
 * Issue #1480：摘要缓存数值字段校验。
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
import { KnowledgeDigestService } from '@openliri/knowledge/KnowledgeDigestService';

let home: string;
let previousOverride: string | null;

beforeEach(() => {
  previousOverride = getUserDataDirOverride();
  home = mkdtempSync(join(tmpdir(), 'kb-digest-cache-numeric-'));
  setUserDataDirOverride(home);
  const knowledgeDir = join(home, 'knowledge');
  mkdirSync(knowledgeDir, { recursive: true });
  writeFileSync(
    join(knowledgeDir, 'a.md'),
    '---\ntitle: A\ntags: [t1]\n---\n\nalpha content',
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

describe('摘要缓存数值校验', () => {
  it('负数 wordCount 缓存被判非法并重建；合法缓存读取不回归', async () => {
    const svc = new KnowledgeDigestService();
    await svc.buildDigest();
    const cachePath = svc.getCachePath();
    const cache = JSON.parse(readFileSync(cachePath, 'utf-8')) as {
      docs: Array<{ wordCount: number }>;
    };
    cache.docs[0]!.wordCount = -5;
    writeFileSync(cachePath, JSON.stringify(cache), 'utf-8');

    const svc2 = new KnowledgeDigestService();
    const loaded = await svc2.loadDigest();
    expect(loaded.docs[0]?.title).toBe('A');
    expect(loaded.docs[0]?.wordCount).toBeGreaterThanOrEqual(0);
    expect(loaded.docs[0]?.wordCount).not.toBe(-5);

    const saved = JSON.parse(readFileSync(cachePath, 'utf-8')) as {
      docs: Array<{ wordCount: number }>;
    };
    expect(saved.docs[0]!.wordCount).toBeGreaterThanOrEqual(0);
  });
});
