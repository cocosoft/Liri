/**
 * Issue #436：摘要回退应 trim/折叠空白，空正文摘要为空字符串。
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
  home = mkdtempSync(join(tmpdir(), 'kb-digest-summary-'));
  setUserDataDirOverride(home);
  mkdirSync(join(home, 'knowledge'), { recursive: true });
  writeFileSync(
    join(home, 'knowledge', 'empty.md'),
    '---\ntitle: Empty\n---\n\n   \n',
    'utf-8'
  );
  writeFileSync(
    join(home, 'knowledge', 'body.md'),
    '---\ntitle: Body\n---\n\n  line one\nline two  ',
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

describe('KnowledgeDigestService 摘要回退', () => {
  it('空正文 summary 为空，正文摘要 trim 折叠空白后加省略号', async () => {
    const cache = await new KnowledgeDigestService().buildDigest();
    const empty = cache.docs.find((d) => d.path === 'empty.md');
    const body = cache.docs.find((d) => d.path === 'body.md');
    expect(empty?.summary).toBe('');
    expect(body?.summary).toBe('line one line two...');
  });
});
