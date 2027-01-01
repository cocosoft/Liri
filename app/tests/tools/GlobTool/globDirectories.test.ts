/**
 * Issue #2799：glob 非递归 `*` 必须返回匹配的目录项，否则仅有子目录的目录
 * 会与空目录无法区分（真机 `glob('*', sessionsDir)` 返回 []）。
 */
import { afterEach, describe, expect, test } from 'bun:test';
import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { glob, globAsync } from '@openliri/tool-workspace';

const dirs: string[] = [];
afterEach(() => {
  while (dirs.length > 0) {
    try {
      rmSync(dirs.pop()!, { recursive: true, force: true });
    } catch {
      // @ignore-catch — 临时目录清理失败不影响断言
    }
  }
});

function makeRoot(): string {
  const root = mkdtempSync(join(tmpdir(), 'glob-dirs-'));
  dirs.push(root);
  mkdirSync(join(root, 'sessions', '57971aa3'), { recursive: true });
  mkdirSync(join(root, 'sessions', '8f42488a'), { recursive: true });
  writeFileSync(join(root, 'sessions', 'README.md'), 'x\n');
  mkdirSync(join(root, 'empty'), { recursive: true });
  return root;
}

describe('glob 目录项匹配（#2799）', () => {
  test('glob/globAsync("*") 返回根层目录（以分隔符结尾）与文件', async () => {
    const root = makeRoot();
    const sessions = join(root, 'sessions');
    const sync = glob('*', sessions);
    const async_ = await globAsync('*', sessions);
    expect(async_.filenames).toEqual(sync.filenames);
    const normalized = async_.filenames.map((p) => p.replace(/\\/g, '/'));
    expect(normalized.some((p) => p.endsWith('/57971aa3/'))).toBe(true);
    expect(normalized.some((p) => p.endsWith('/8f42488a/'))).toBe(true);
    expect(normalized.some((p) => p.endsWith('/README.md'))).toBe(true);
  });

  test('仅有子目录的目录返回目录项；真正空目录仍返回空结果', async () => {
    const root = makeRoot();
    const onlyDirs = await globAsync('*', join(root, 'sessions', '57971aa3'));
    expect(onlyDirs.filenames).toEqual([]);

    const empty = await globAsync('*', join(root, 'empty'));
    expect(empty.filenames).toEqual([]);

    const parent = await globAsync('*', root);
    // parent 含 sessions/ 与 empty/ 两个目录项，能区分“有内容”与空目录
    const normalized = parent.filenames.map((p) => p.replace(/\\/g, '/'));
    expect(normalized.some((p) => p.endsWith('/sessions/'))).toBe(true);
    expect(normalized.some((p) => p.endsWith('/empty/'))).toBe(true);
  });

  test('显式目录名模式也能命中目录项', async () => {
    const root = makeRoot();
    const r = await globAsync('sessions', root);
    expect(r.filenames).toHaveLength(1);
    expect(r.filenames[0].replace(/\\/g, '/').endsWith('/sessions/')).toBe(
      true
    );
  });
});
