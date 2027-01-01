/**
 * Issue #2813：Windows 受管落点改为会话级 temp 叶子目录，避免整棵 ~/.pyapp/temp 被 oversized 过滤跳过。
 */
import { describe, expect, it } from 'bun:test';
import { join, resolve } from 'node:path';
import { resolveTempDir } from '@openliri/infra/environment';
import {
  buildShellManagedWritableDirs,
  resolveManagedSessionTempDir,
} from '@openliri/tool-runtime/bash/bashLandlockExec';

describe('会话级 temp 写入授权（#2813）', () => {
  it('resolveManagedSessionTempDir 返回 temp/sessions/<sid> 叶子', () => {
    const sid = 'session_leaf_test';
    expect(resolveManagedSessionTempDir(sid)).toBe(
      resolve(join(resolveTempDir(), 'sessions', sid))
    );
  });

  it('Windows 受管目录包含会话叶子且不包含 temp 根', () => {
    const dirs = buildShellManagedWritableDirs({
      cwd: process.cwd(),
      includeTempRoot: false,
      sessionId: 'session_leaf_test',
    });
    expect(dirs).toContain(resolveManagedSessionTempDir('session_leaf_test'));
    expect(dirs).not.toContain(resolve(resolveTempDir()));
  });
});
