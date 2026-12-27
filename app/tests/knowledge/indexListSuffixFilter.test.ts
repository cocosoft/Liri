/**
 * Issue #1599：IndexManager.listPages 仅按 basename 排除 index/log。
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
  root = mkdtempSync(join(tmpdir(), 'kb-index-suffix-'));
  mkdirSync(join(root, 'wiki'), { recursive: true });
  for (const name of ['blog', 'reindex', 'a']) {
    writeFileSync(
      join(root, 'wiki', `${name}.md`),
      `---\nid: ${name}\ntitle: ${name}\nkind: note\n---\nbody`,
      'utf-8'
    );
  }
  writeFileSync(join(root, 'index.md'), '# Index', 'utf-8');
  writeFileSync(join(root, 'log.md'), '# Log', 'utf-8');
});

afterEach(() => {
  try {
    rmSync(root, { recursive: true, force: true });
  } catch {
    // Windows 临时目录句柄释放滞后时交给系统清理
  }
});

describe('IndexManager listPages 后缀过滤', () => {
  it('blog/reindex 正常页面不误排；index/log 仍排除', async () => {
    const index = new IndexManager(root);
    const pages = await index.listPages();
    expect(pages).toContain('wiki/blog.md');
    expect(pages).toContain('wiki/reindex.md');
    expect(pages).toContain('wiki/a.md');
    expect(pages).not.toContain('index.md');
    expect(pages).not.toContain('log.md');

    await index.updateIndexMd();
    const md = readFileSync(join(root, 'index.md'), 'utf-8');
    expect(md).toContain('[[blog|blog]]');
    expect(md).toContain('[[reindex|reindex]]');
    expect(md).toContain('[[a|a]]');
  });
});
