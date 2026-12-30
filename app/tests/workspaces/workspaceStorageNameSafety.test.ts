/**
 * WorkspaceStorage 工作空间名称路径段校验回归（issue #2512）。
 */
import { afterEach, beforeEach, describe, expect, it } from 'bun:test';
import { existsSync, mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  getUserDataDirOverride,
  setUserDataDirOverride,
} from '@openliri/infra/environment';
import lifecycle from '../../../packages/workspaces/src/workspaces/commands/lifecycle';
import {
  createWorkspace,
  deleteWorkspace,
} from '../../../packages/workspaces/src/workspaces/WorkspaceStorage';

let home: string;
let previousOverride: string | null;

beforeEach(() => {
  previousOverride = getUserDataDirOverride();
  home = mkdtempSync(join(tmpdir(), 'workspace-name-safety-'));
  setUserDataDirOverride(home);
});

afterEach(() => {
  setUserDataDirOverride(previousOverride);
  try {
    rmSync(home, { recursive: true, force: true });
  } catch {
    // Windows 句柄释放滞后交给系统清理
  }
});

describe('WorkspaceStorage 名称安全（issue #2512）', () => {
  it('createWorkspace 拒绝 ../ 与绝对路径名称', async () => {
    const evilRel = `../evil-${Date.now()}`;
    await expect(createWorkspace(evilRel)).rejects.toThrow();
    expect(existsSync(join(home, '..', `evil-${Date.now()}`))).toBe(false);
    await expect(createWorkspace('/tmp/abs-evil')).rejects.toThrow();
    await expect(createWorkspace('   ')).rejects.toThrow();
  });

  it('lifecycle new/rename 拒绝越界名称并保持合法工作空间', async () => {
    const badNew = await lifecycle.handleNew('../../evil-ws');
    expect(badNew.success).toBe(false);

    const ok = await lifecycle.handleNew('good-ws 描述');
    expect(ok.success).toBe(true);
    const createdPath = (ok.data as { path?: string })?.path;
    expect(createdPath).toBeDefined();
    expect(existsSync(createdPath!)).toBe(true);

    const badRename = await lifecycle.handleRename(
      'good-ws ../../evil-renamed'
    );
    expect(badRename.success).toBe(false);
    expect(existsSync(createdPath!)).toBe(true);
  });

  it('deleteWorkspace 拒绝删除工作空间根之外的路径', async () => {
    const outside = mkdtempSync(join(tmpdir(), 'workspace-outside-'));
    try {
      await expect(deleteWorkspace(outside)).rejects.toThrow();
    } finally {
      rmSync(outside, { recursive: true, force: true });
    }
  });
});
