/**
 * Issue #1302：buildDigest 构建期间失效不得持久化过期缓存。
 */
import { afterEach, beforeEach, describe, expect, it } from 'bun:test';
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  getUserDataDirOverride,
  setUserDataDirOverride,
} from '@openliri/infra/environment';
import {
  KnowledgeDigestService,
  type DocDigest,
} from '@openliri/knowledge/KnowledgeDigestService';

interface DigestInternals {
  extractDigest(filePath: string): Promise<DocDigest | null>;
}

let home: string;
let previousOverride: string | null;

beforeEach(() => {
  previousOverride = getUserDataDirOverride();
  home = mkdtempSync(join(tmpdir(), 'kb-digest-invalidate-'));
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

describe('摘要构建失效竞态', () => {
  it('构建期间 invalidate 不落盘；后续加载重新构建并持久化', async () => {
    const svc = new KnowledgeDigestService();
    const internals = svc as unknown as DigestInternals;
    const original = internals.extractDigest.bind(svc);
    let invalidated = false;
    internals.extractDigest = async (filePath: string) => {
      const digest = await original(filePath);
      if (!invalidated) {
        invalidated = true;
        svc.invalidate();
      }
      return digest;
    };

    const built = await svc.buildDigest();
    expect(built.docs).toHaveLength(1);
    expect(existsSync(svc.getCachePath())).toBe(false);

    const loaded = await svc.loadDigest();
    expect(loaded.docs).toHaveLength(1);
    expect(existsSync(svc.getCachePath())).toBe(true);
  });
});
