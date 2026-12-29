/**
 * 租户/路径隔离根因回归：pathBoundary 与 PathValidator 的符号链接/junction 逃逸。
 */
import { afterAll, describe, expect, it } from 'bun:test';
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  rmSync,
  symlinkSync,
} from 'node:fs';
import { homedir, tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  evaluateDangerousFileWrite,
  evaluateOutOfWorkspaceWrite,
  evaluateProtectedReadPath,
  evaluateProtectedWritePath,
} from '@openliri/infra/permission/guards/pathBoundary';
import { PathValidator } from '@openliri/infra/security/validation/PathValidator';

const dirs: string[] = [];
function tempDir(prefix: string): string {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  dirs.push(dir);
  return dir;
}
function makeLink(target: string, link: string): boolean {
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
  for (const d of dirs) {
    try {
      rmSync(d, { recursive: true, force: true });
    } catch {
      /* ignore */
    }
  }
});

describe('pathBoundary 符号链接逃逸根因修复', () => {
  it('工作区内 symlink 指向工作区外 ⇒ 越界写命中', () => {
    const base = tempDir('pb-escape-');
    const ws = join(base, 'ws');
    const outside = join(base, 'outside');
    mkdirSync(ws);
    mkdirSync(outside);
    const link = join(ws, 'escape');
    if (!makeLink(outside, link)) return;
    const hit = evaluateOutOfWorkspaceWrite(
      'file_write',
      { file_path: join(link, 'x.txt'), content: 'x' },
      [ws]
    );
    expect(hit).not.toBeNull();
  });

  it('工作区内 symlink 指向 home ⇒ 受保护读/写命中', () => {
    const base = tempDir('pb-home-');
    const ws = join(base, 'ws');
    mkdirSync(ws);
    const link = join(ws, 'homelink');
    if (!makeLink(homedir(), link)) return;
    expect(
      evaluateProtectedReadPath('file_read', {
        file_path: join(link, '.ssh', 'id_rsa'),
      })
    ).not.toBeNull();
    expect(
      evaluateProtectedWritePath('file_write', {
        file_path: join(link, '.bashrc'),
        content: 'x',
      })
    ).not.toBeNull();
  });

  it('symlink 指向含 .git 目录 ⇒ 危险文件写入命中', () => {
    const base = tempDir('pb-git-');
    const ws = join(base, 'ws');
    const outside = join(base, 'outside');
    mkdirSync(ws);
    mkdirSync(join(outside, '.git'), { recursive: true });
    const link = join(ws, 'repo');
    if (!makeLink(outside, link)) return;
    expect(
      evaluateDangerousFileWrite(
        'file_write',
        { file_path: join(link, '.git', 'config'), content: 'x' },
        ws
      )
    ).not.toBeNull();
  });
});

describe('PathValidator realpath 边界根因修复', () => {
  it('允许根内 symlink 指向拒绝目录/根外 ⇒ 拒绝；正常路径放行', () => {
    const base = tempDir('pv-link-');
    const ws = join(base, 'ws');
    const outside = join(base, 'outside');
    mkdirSync(ws);
    mkdirSync(outside);
    const link = join(ws, 'escape');
    if (!makeLink(outside, link)) return;
    const validator = new PathValidator({
      allowedPaths: [ws],
      deniedPaths: [outside],
    });
    expect(validator.validate(join(link, 'x.txt'), 'read').allowed).toBe(false);
    expect(validator.validate(join(ws, 'normal.txt'), 'read').allowed).toBe(
      true
    );
    // 通过 symlink 写 home 受保护文件 ⇒ 拒绝
    const homeLink = join(ws, 'homelink');
    if (makeLink(homedir(), homeLink)) {
      expect(
        validator.validate(join(homeLink, '.bashrc'), 'write').allowed
      ).toBe(false);
    }
  });
});
