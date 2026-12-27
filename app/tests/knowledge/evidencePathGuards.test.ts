/**
 * Issue #1645：EvidenceLocator 路径入参守卫。
 */
import { afterEach, beforeEach, describe, expect, it } from 'bun:test';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  buildDocCitation,
  findRawForPage,
} from '@openliri/knowledge/evidence/EvidenceLocator';

let rawDir: string;

beforeEach(() => {
  rawDir = mkdtempSync(join(tmpdir(), 'kb-evidence-path-guard-'));
  writeFileSync(join(rawDir, 'raw.txt'), 'raw', 'utf-8');
  writeFileSync(
    join(rawDir, 'raw.txt.meta.json'),
    JSON.stringify({ pages: ['page.md'] }),
    'utf-8'
  );
});

afterEach(() => {
  try {
    rmSync(rawDir, { recursive: true, force: true });
  } catch {
    // Windows 临时目录句柄释放滞后时交给系统清理
  }
});

describe('EvidenceLocator 路径入参守卫', () => {
  it('非字符串路径安全返回；正常引用/反查不回归', async () => {
    expect(buildDocCitation(null as never, { page: 1 })).toBe('');
    expect(await findRawForPage(123 as never, rawDir)).toBeNull();

    expect(buildDocCitation('/a/b/doc.md', { page: 2, section: 'Intro' })).toBe(
      'doc.md#p.2§Intro'
    );
    expect(await findRawForPage('page.md', rawDir)).toBe(
      join(rawDir, 'raw.txt')
    );
  });
});
