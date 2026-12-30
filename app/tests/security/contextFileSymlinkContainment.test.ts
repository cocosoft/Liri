/**
 * P1（issue #2546）：上下文加载器必须做**真实路径包含校验**。
 *
 * 修复前 `WorkspaceScanner` / `ProjectFileReader` / `UserContextService` 直接
 * `statSync` / `readFileSync`：工作区内一个指向根外的符号链接 / junction 就能把
 * 外部文件内容读进提示词（凭据泄露 + 间接提示词注入）。
 *
 * 现在统一走 `resolveContainedRealPath`（realpath 规范化 + 包含校验，越界 ⇒ null）。
 */
import { afterAll, describe, expect, it } from 'bun:test';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { resolveContainedRealPath } from '@openliri/infra/environment';
import { scanWorkspaceFiles } from '../../../packages/workspaces/src/workspaces/WorkspaceScanner';
import { readProjectFiles } from '../../src/context/ProjectFileReader';

const tempRoots: string[] = [];

function makeTempRoot(): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ctx-symlink-'));
  tempRoots.push(dir);
  return dir;
}

/** 建链接；平台不支持（无权限）时返回 false，测试跳过该断言 */
function trySymlink(target: string, link: string, type: 'file' | 'junction') {
  try {
    fs.symlinkSync(target, link, type);
    return true;
  } catch {
    return false;
  }
}

afterAll(() => {
  for (const dir of tempRoots.splice(0)) {
    try {
      fs.rmSync(dir, { recursive: true, force: true });
    } catch {
      // 清理失败不影响断言
    }
  }
});

describe('#2546 上下文加载器拒绝越界符号链接', () => {
  it('resolveContainedRealPath：根内放行，junction 越界拒绝', () => {
    const root = makeTempRoot();
    const outside = makeTempRoot();
    fs.writeFileSync(path.join(outside, 'secret.md'), 'TOP-SECRET-OUTSIDE');
    fs.writeFileSync(path.join(root, 'inside.md'), 'inside');
    expect(trySymlink(outside, path.join(root, 'AGENTS'), 'junction')).toBe(
      true
    );

    expect(
      resolveContainedRealPath(root, path.join(root, 'inside.md'))
    ).not.toBe(null);
    expect(
      resolveContainedRealPath(root, path.join(root, 'AGENTS', 'secret.md'))
    ).toBeNull();
    expect(
      resolveContainedRealPath(root, path.join('..', 'outside-secret.md'))
    ).toBeNull();
  });

  it('WorkspaceScanner：AGENTS junction 不再把根外文件读进上下文', () => {
    const root = makeTempRoot();
    const outside = makeTempRoot();
    fs.writeFileSync(path.join(outside, 'secret.md'), 'TOP-SECRET-OUTSIDE');
    expect(trySymlink(outside, path.join(root, 'AGENTS'), 'junction')).toBe(
      true
    );

    const files = scanWorkspaceFiles(root);
    expect(files.agentsDirFiles).toEqual([]);
    expect(files.agentsMd).toBeNull();
  });

  it('WorkspaceScanner：根内正常文件仍读取（不误伤）', () => {
    const root = makeTempRoot();
    fs.writeFileSync(path.join(root, 'AGENTS.md'), '# Agents\nhello');
    fs.mkdirSync(path.join(root, 'AGENTS'));
    fs.writeFileSync(path.join(root, 'AGENTS', 'note.md'), 'note-body');

    const files = scanWorkspaceFiles(root);
    expect(files.agentsMd?.content).toContain('hello');
    expect(files.agentsDirFiles.map((f) => f.name)).toEqual(['note.md']);
  });

  it('ProjectFileReader：Liri.md 指向根外时不读取', () => {
    const root = makeTempRoot();
    const outside = makeTempRoot();
    const secret = path.join(outside, 'secret.md');
    fs.writeFileSync(secret, 'TOP-SECRET-OUTSIDE');
    if (!trySymlink(secret, path.join(root, 'Liri.md'), 'file')) return;

    const files = readProjectFiles(root);
    expect(files.pyAppMd).toBeNull();
  });

  it('ProjectFileReader：根内 Liri.md 仍读取（不误伤）', () => {
    const root = makeTempRoot();
    fs.writeFileSync(path.join(root, 'Liri.md'), '# Project rules');
    const files = readProjectFiles(root);
    expect(files.pyAppMd).toContain('Project rules');
  });
});
