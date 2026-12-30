/**
 * P1（issue #2510）：受保护路径比较必须与文件系统大小写语义一致。
 *
 * 修复前 `normalizePath` 只把反斜杠换成斜杠：Windows 上 `~/.BASHRC`、
 * `~/.SSH/authorized_keys` 与清单里的真实大小写不相等 ⇒ 读写闸（D4 deny 地板）被绕过。
 * 现口径：Windows 比较键统一小写；POSIX 保持精确大小写（不放宽）。
 */
import { describe, expect, it } from 'bun:test';
import os from 'node:os';
import path from 'node:path';
import {
  isProtectedDirectory,
  isProtectedFile,
  isReadProtected,
  isWriteProtected,
} from '@openliri/infra/security/files/ProtectedPaths';
import { evaluateProtectedWritePath } from '@openliri/infra/permission/guards/pathBoundary';

const home = os.homedir();
const isWindows = process.platform === 'win32';

describe('#2510 ProtectedPaths 大小写归一', () => {
  it('Windows：大小写变体命中同一受保护文件 / 目录', () => {
    if (!isWindows) return;
    expect(isProtectedFile(path.join(home, '.BASHRC'))).toBe(true);
    expect(isProtectedDirectory(path.join(home, '.SSH'))).toBe(true);
    expect(isWriteProtected(path.join(home, '.SSH', 'AUTHORIZED_KEYS'))).toBe(
      true
    );
    expect(isReadProtected(path.join(home, '.Aws', 'credentials'))).toBe(true);
  });

  it('Windows：大小写变体的写闸拒绝与原始路径同一原因', () => {
    if (!isWindows) return;
    const hit = evaluateProtectedWritePath('file_write', {
      file_path: path.join(home, '.BASHRC'),
    });
    expect(hit).not.toBeNull();
    expect(String(hit?.reason)).toContain('受保护');
  });

  it('原始大小写仍命中（不误伤）', () => {
    expect(isWriteProtected(path.join(home, '.bashrc'))).toBe(true);
    expect(
      evaluateProtectedWritePath('file_write', {
        file_path: path.join(home, '.ssh', 'authorized_keys'),
      })
    ).not.toBeNull();
  });

  it('POSIX：保持精确大小写，不放宽为大小写不敏感', () => {
    if (isWindows) return;
    expect(isWriteProtected(path.join(home, '.BASHRC'))).toBe(false);
  });
});
