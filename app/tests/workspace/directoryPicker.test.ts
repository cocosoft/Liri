/**
 * Phase 4.3：应用内目录选择器（浏览器/远程环境无 Tauri 原生对话框时的兜底）。
 * 仅列目录 + 在指定父目录内新建目录；不删除/移动。
 */
import { afterAll, describe, expect, it } from 'bun:test';
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { runWithPrincipal } from '@openliri/kernel/identity/requestScope';
import { resolveScopedWorkspaceRoot } from '@openliri/infra/environment';

import {
  createDirectory,
  listDirectories,
} from '../../src/workspace/DirectoryPicker';

const roots: string[] = [];

afterAll(() => {
  for (const root of roots) {
    try {
      rmSync(root, { recursive: true, force: true });
    } catch {
      /* 清理失败不影响断言 */
    }
  }
});

function makeRoot(): string {
  const root = mkdtempSync(join(tmpdir(), 'ws-dir-picker-'));
  roots.push(root);
  return root;
}

describe('DirectoryPicker', () => {
  it('列出目录：只返回子目录，返回 parent/roots，非法路径报错', async () => {
    const root = makeRoot();
    mkdirSync(join(root, 'alpha'));
    mkdirSync(join(root, 'beta'));
    writeFileSync(join(root, 'file.txt'), 'x', 'utf-8');

    const listing = await listDirectories(root);
    expect(listing.path).toBe(root);
    expect(listing.entries.map((e) => e.name)).toEqual(['alpha', 'beta']);
    expect(listing.entries[0]!.path).toBe(join(root, 'alpha'));
    expect(listing.parent).toBeTruthy();
    expect(listing.roots.length).toBeGreaterThan(0);
    expect(listing.truncated).toBe(false);

    await expect(listDirectories(join(root, 'missing'))).rejects.toMatchObject({
      code: 'not-found',
    });
    await expect(listDirectories(join(root, 'file.txt'))).rejects.toMatchObject(
      {
        code: 'not-directory',
      }
    );
  });

  it('已认证身份：只能列出/新建该身份工作区根内目录', async () => {
    const dataRoot = makeRoot();
    const prev = process.env.LIRI_DATA_DIR;
    process.env.LIRI_DATA_DIR = dataRoot;
    try {
      const principal = {
        tenantId: 'tenant-a',
        userId: 'user-a',
        roles: ['user'],
      };
      const root = resolveScopedWorkspaceRoot(principal);
      mkdirSync(root, { recursive: true });
      const outside = makeRoot();

      await expect(
        runWithPrincipal(principal, () => listDirectories(outside))
      ).rejects.toMatchObject({ code: 'forbidden' });

      const listing = await runWithPrincipal(principal, () =>
        listDirectories()
      );
      expect(listing.path).toBe(root);
      expect(listing.parent).toBeNull();
      expect(listing.roots).toEqual([{ name: '工作区', path: root }]);

      await expect(
        runWithPrincipal(principal, () => createDirectory(outside, 'x'))
      ).rejects.toMatchObject({ code: 'forbidden' });

      const created = await runWithPrincipal(principal, () =>
        createDirectory(root, 'inside')
      );
      expect(created.path).toBe(join(root, 'inside'));
    } finally {
      if (prev === undefined) delete process.env.LIRI_DATA_DIR;
      else process.env.LIRI_DATA_DIR = prev;
    }
  });

  it('新建目录：校验名称，已存在报 conflict，成功返回路径', async () => {
    const root = makeRoot();
    const created = await createDirectory(root, 'new-folder');
    expect(created.path).toBe(join(root, 'new-folder'));
    expect(existsSync(created.path)).toBe(true);

    await expect(createDirectory(root, 'new-folder')).rejects.toMatchObject({
      code: 'conflict',
    });
    for (const bad of ['', '.', '..', 'a/b', 'a\\b']) {
      await expect(createDirectory(root, bad)).rejects.toMatchObject({
        code: 'invalid-request',
      });
    }
  });
});
