/**
 * Issue #1672：findRawForPage meta.pages 混合类型过滤。
 */
import { afterEach, beforeEach, describe, expect, it } from 'bun:test';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { findRawForPage } from '@openliri/knowledge/evidence/EvidenceLocator';

let rawDir: string;

beforeEach(() => {
  rawDir = mkdtempSync(join(tmpdir(), 'kb-evidence-meta-pages-'));
  writeFileSync(join(rawDir, 'raw.txt'), 'raw', 'utf-8');
  writeFileSync(
    join(rawDir, 'raw.txt.meta.json'),
    JSON.stringify({ pages: [123, 'page.md'] }),
    'utf-8'
  );
  writeFileSync(join(rawDir, 'raw2.txt'), 'raw2', 'utf-8');
  writeFileSync(
    join(rawDir, 'raw2.txt.meta.json'),
    JSON.stringify({ pages: ['p2.md'] }),
    'utf-8'
  );
  writeFileSync(join(rawDir, 'bad.meta.json'), '{bad', 'utf-8');
});

afterEach(() => {
  try {
    rmSync(rawDir, { recursive: true, force: true });
  } catch {
    // Windows 临时目录句柄释放滞后时交给系统清理
  }
});

describe('Evidence meta.pages 混合类型过滤', () => {
  it('非字符串页项跳过；正常与损坏 meta 不回归', async () => {
    expect(await findRawForPage('page.md', rawDir)).toBe(
      join(rawDir, 'raw.txt')
    );
    expect(await findRawForPage('p2.md', rawDir)).toBe(
      join(rawDir, 'raw2.txt')
    );
  });
});
