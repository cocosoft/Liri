/**
 * Issue #767：KnowledgeDigestService.searchDigest domain 需 trim，空白视为全库。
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
  home = mkdtempSync(join(tmpdir(), 'kb-digest-domain-'));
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

describe('摘要检索 domain 规范化', () => {
  it('前后空白 trim，纯空白视为全库', async () => {
    const svc = new KnowledgeDigestService();
    await svc.buildDigest();

    expect((await svc.searchDigest('alpha')).length).toBe(2);

    const trimmed = await svc.searchDigest('alpha', ' botany ');
    expect(trimmed.map((d) => d.path.replace(/\\/g, '/'))).toEqual([
      'domains/botany/a.md',
    ]);

    expect((await svc.searchDigest('alpha', '   ')).length).toBe(2);

    const other = await svc.searchDigest('alpha', 'other');
    expect(other.map((d) => d.path.replace(/\\/g, '/'))).toEqual([
      'domains/other/b.md',
    ]);
  });
});
