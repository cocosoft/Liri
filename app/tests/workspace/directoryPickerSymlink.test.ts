/**
 * DirectoryPicker 列出符号链接/junction 目录回归（issue #2291）。
 */
import { afterAll, describe, expect, it } from 'bun:test';
import { mkdirSync, mkdtempSync, rmSync, symlinkSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { listDirectories } from '../../src/workspace/DirectoryPicker';

const roots: string[] = [];
afterAll(() => {
  for (const root of roots) {
    try {
      rmSync(root, { recursive: true, force: true });
    } catch {
      // 清理失败不影响断言
    }
  }
});

describe('DirectoryPicker 链接目录（issue #2291）', () => {
  it('符号链接/junction 指向目录时出现在列表中', async () => {
    const root = mkdtempSync(join(tmpdir(), 'ws-dir-link-'));
    roots.push(root);
    const real = join(root, 'real');
    const linked = join(root, 'linked');
    mkdirSync(real);
    try {
      symlinkSync(
        real,
        linked,
        process.platform === 'win32' ? 'junction' : 'dir'
      );
    } catch {
      // 无权限创建链接的环境跳过
      return;
    }
    const listing = await listDirectories(root);
    expect(listing.entries.map((e) => e.name)).toContain('real');
    expect(listing.entries.map((e) => e.name)).toContain('linked');
  });
});
