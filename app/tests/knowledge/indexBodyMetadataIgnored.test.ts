/**
 * Issue #1642：IndexManager 元数据仅来自 frontmatter，正文行不污染。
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
import { IndexManager } from '@openliri/knowledge/IndexManager';

let root: string;

beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), 'kb-index-body-meta-'));
  mkdirSync(join(root, 'wiki'), { recursive: true });
  writeFileSync(
    join(root, 'wiki', 'bodyfake.md'),
    'needle body\ntitle: Fake\nkind: evil\nid: fakeid\nsummary: S',
    'utf-8'
  );
  writeFileSync(
    join(root, 'wiki', 'p.md'),
    '---\nid: p1\ntitle: Real\nkind: note\nsummary: Sum\n---\nbody',
    'utf-8'
  );
});

afterEach(() => {
  try {
    rmSync(root, { recursive: true, force: true });
  } catch {
    // Windows 临时目录句柄释放滞后时交给系统清理
  }
});

describe('IndexManager 正文元数据不污染', () => {
  it('仅 frontmatter 生效；正常元数据索引/上下文不回归', async () => {
    const index = new IndexManager(root);
    await index.updateIndexMd();
    const md = readFileSync(join(root, 'index.md'), 'utf-8');
    expect(md).not.toContain('Fake');
    expect(md).not.toContain('evil');
    expect(md).not.toContain('fakeid');
    expect(md).toContain('bodyfake');
    expect(md).toContain('[[p1|Real — `p1`]]');
    expect(md).toContain('## note');

    const ctx = await index.getIndexContext(10);
    expect(ctx).not.toContain('Fake');
    expect(ctx).not.toContain('[evil]');
    expect(ctx).toContain('bodyfake');
    expect(ctx).toContain('[note] Real — Sum');
  });
});
