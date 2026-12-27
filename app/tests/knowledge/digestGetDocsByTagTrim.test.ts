/**
 * Issue #800：KnowledgeDigestService.getDocsByTag 需 trim/校验 tag 类型。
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
  home = mkdtempSync(join(tmpdir(), 'kb-digest-tag-'));
  setUserDataDirOverride(home);
  const root = join(home, 'knowledge');
  mkdirSync(root, { recursive: true });
  writeFileSync(
    join(root, 'a.md'),
    '---\ntitle: A\ntags: [t1]\n---\n\nalpha body',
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

describe('摘要按标签查询规范化', () => {
  it('tag trim/大小写不敏感，非法/空白返回空', async () => {
    const svc = new KnowledgeDigestService();
    await svc.buildDigest();

    expect((await svc.getDocsByTag(' t1 ')).map((d) => d.path)).toEqual([
      'a.md',
    ]);
    expect((await svc.getDocsByTag('T1')).map((d) => d.path)).toEqual(['a.md']);
    expect(await svc.getDocsByTag('   ')).toEqual([]);
    expect(await svc.getDocsByTag(123 as never)).toEqual([]);
  });
});
