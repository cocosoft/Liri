/**
 * issue #1896：统一工作区路径规范化（参考 DSH Workspace realpathNormalize 口径）。
 *
 * 覆盖：
 * - 全限定路径判定（POSIX / Windows 盘符与 UNC）；
 * - canonicalizeWorkspacePath（存在目录 / 尾斜杠 / `..` / 符号链接 / 不存在尾段）；
 * - workspacePathKey（Windows 大小写不敏感、POSIX 大小写敏感）；
 * - isSafePathSegment（项目 id 等单段路径注入防护）；
 * - isPathWithin（规范化包含判断，符号链接逃逸必须拒绝）。
 */
import { afterAll, describe, expect, it } from 'bun:test';
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  realpathSync,
  rmSync,
  symlinkSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import {
  canonicalizeWorkspacePath,
  isFullyQualifiedWorkspacePath,
  isPathWithin,
  isSafePathSegment,
  workspacePathKey,
} from '@openliri/infra/environment';

const roots: string[] = [];

function makeTempDir(prefix: string): string {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  roots.push(dir);
  return dir;
}

function makeDirLink(target: string, link: string): boolean {
  try {
    symlinkSync(
      target,
      link,
      process.platform === 'win32' ? 'junction' : 'dir'
    );
    return true;
  } catch {
    return false;
  }
}

afterAll(() => {
  for (const dir of roots) {
    try {
      rmSync(dir, { recursive: true, force: true });
    } catch {
      /* 清理失败不影响断言 */
    }
  }
});

describe('全限定路径判定（DSH fullyQualifiedWorkspacePath 同口径）', () => {
  it('POSIX：只接受 posix 绝对路径', () => {
    expect(isFullyQualifiedWorkspacePath('/tmp/project', 'linux')).toBe(true);
    expect(isFullyQualifiedWorkspacePath('tmp/project', 'linux')).toBe(false);
    expect(isFullyQualifiedWorkspacePath('C:\\project', 'linux')).toBe(false);
  });

  it('Windows：接受盘符与 UNC，拒绝盘符相对与裸根', () => {
    expect(isFullyQualifiedWorkspacePath('C:\\project', 'win32')).toBe(true);
    expect(isFullyQualifiedWorkspacePath('C:/project', 'win32')).toBe(true);
    expect(isFullyQualifiedWorkspacePath('\\\\server\\share\\p', 'win32')).toBe(
      true
    );
    expect(isFullyQualifiedWorkspacePath('C:project', 'win32')).toBe(false);
    expect(isFullyQualifiedWorkspacePath('\\project', 'win32')).toBe(false);
    expect(isFullyQualifiedWorkspacePath('/project', 'win32')).toBe(false);
  });
});

describe('canonicalizeWorkspacePath：realpath 唯一规范化', () => {
  it('解析尾斜杠、.. 与符号链接', () => {
    const dir = makeTempDir('canon-real-');
    const real = realpathSync(dir);
    expect(canonicalizeWorkspacePath(`${dir}/`)).toBe(real);
    expect(canonicalizeWorkspacePath(join(dir, 'sub', '..'))).toBe(real);

    const link = join(dir, '..', `canon-link-${Date.now()}`);
    if (!makeDirLink(dir, link)) return;
    roots.push(link);
    expect(canonicalizeWorkspacePath(link)).toBe(real);
  });

  it('目标尚不存在时解析最近存在祖先（含符号链接父目录）', () => {
    const base = makeTempDir('canon-missing-');
    const realBase = realpathSync(base);
    expect(canonicalizeWorkspacePath(join(base, 'a', 'b'))).toBe(
      join(realBase, 'a', 'b')
    );

    const target = join(base, 'target');
    mkdirSync(target);
    const link = join(base, 'link');
    if (!makeDirLink(target, link)) return;
    expect(canonicalizeWorkspacePath(join(link, 'future', 'file.txt'))).toBe(
      join(realpathSync(target), 'future', 'file.txt')
    );
  });

  it('workspacePathKey 去尾分隔符并按平台处理大小写', () => {
    const dir = makeTempDir('canon-key-');
    const real = realpathSync(dir);
    expect(workspacePathKey(`${dir}/`)).toBe(workspacePathKey(dir));
    if (process.platform === 'win32') {
      expect(workspacePathKey(dir.toUpperCase())).toBe(
        workspacePathKey(dir).toLowerCase()
      );
    } else {
      expect(workspacePathKey(real)).toBe(real);
    }
  });
});

describe('isSafePathSegment：路径段白名单', () => {
  it('接受普通项目 id，拒绝分隔符/穿越/盘符/NUL/空白', () => {
    for (const ok of ['proj_1', 'p-abc', 'abc.def', 'A_B']) {
      expect(isSafePathSegment(ok)).toBe(true);
    }
    for (const bad of [
      '',
      ' ',
      ' a',
      'a ',
      '.',
      '..',
      '../evil',
      'a/b',
      'a\\b',
      'a..b',
      'C:evil',
      'a\0b',
    ]) {
      expect(isSafePathSegment(bad)).toBe(false);
    }
  });
});

describe('isPathWithin：规范化包含判断（禁止符号链接逃逸）', () => {
  it('根内路径（含尚不存在）⇒ true；前缀碰撞与根外 ⇒ false', () => {
    const base = makeTempDir('within-');
    const root = join(base, 'ws');
    mkdirSync(root);
    expect(isPathWithin(root, join(root, 'not-yet', 'a.txt'))).toBe(true);
    expect(isPathWithin(root, join(base, 'ws2', 'a.txt'))).toBe(false);
    expect(isPathWithin(root, join(base, 'outside', 'a.txt'))).toBe(false);
  });

  it('根内符号链接指向根外 ⇒ false（issue #1886/#1887 共同根因）', () => {
    const base = makeTempDir('within-link-');
    const root = join(base, 'ws');
    const outside = join(base, 'outside');
    mkdirSync(root);
    mkdirSync(outside);
    const link = join(root, 'escape');
    if (!makeDirLink(outside, link)) return;

    expect(isPathWithin(root, join(link, 'file.txt'))).toBe(false);
    expect(existsSync(join(outside, 'file.txt'))).toBe(false);
  });

  it('符号链接目标仍在根内 ⇒ true', () => {
    const base = makeTempDir('within-link-ok-');
    const root = join(base, 'ws');
    const insideTarget = join(root, 'real');
    mkdirSync(root);
    mkdirSync(insideTarget);
    const link = join(root, 'alias');
    if (!makeDirLink(insideTarget, link)) return;

    expect(isPathWithin(root, join(link, 'file.txt'))).toBe(true);
  });
});
