/**
 * Issue #1003：KnowledgeDigestService.searchDigest 非字符串 domain 不抛 TypeError。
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
  home = mkdtempSync(join(tmpdir(), 'kb-digest-domain-type-'));
  setUserDataDirOverride(home);
  const botany = join(home, 'knowledge', 'domains', 'botany');
  const other = join(home, 'knowledge', 'domains', 'other');
  mkdirSync(botany, { recursive: true });
  mkdirSync(other, { recursive: true });
  writeFileSync(
    join(botany, 'a.md'),
    '---\ntitle: AlphaBotany\n---\n\nalpha content',
    'utf-8'
  );
  writeFileSync(
    join(other, 'b.md'),
    '---\ntitle: AlphaOther\n---\n\nalpha content',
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

describe('摘要检索 domain 类型校验', () => {
  it('数字 domain 视为未设置；字符串 trim 与空白语义不变', async () => {
    const svc = new KnowledgeDigestService();
    await svc.buildDigest();

    expect(await svc.searchDigest('alpha', 123 as never)).toHaveLength(2);
    expect(
      (await svc.searchDigest('alpha', ' botany ')).map((d) =>
        d.path.replace(/\\/g, '/')
      )
    ).toEqual(['domains/botany/a.md']);
    expect(await svc.searchDigest('alpha', '   ')).toHaveLength(2);
  });
});
