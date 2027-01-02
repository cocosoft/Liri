/**
 * PERM-6 领域读取保护边界：ReadProtectionService 必须按规范化真实路径判断，
 * 不能通过指向敏感文件的符号链接 / junction 绕过读取拦截。
 */
import { afterAll, describe, expect, test } from 'bun:test';
import {
  mkdirSync,
  mkdtempSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { ReadProtectionService } from '../../../packages/infra/src/security/files/ReadProtectionService';

const root = mkdtempSync(join(tmpdir(), 'read-protection-symlink-'));
const realDir = join(root, 'real');
const linkDir = join(root, 'link');
const secretFile = join(realDir, '.env');

mkdirSync(realDir, { recursive: true });
writeFileSync(secretFile, 'SECRET=1');
symlinkSync(
  realDir,
  linkDir,
  process.platform === 'win32' ? 'junction' : 'dir'
);

afterAll(() => {
  rmSync(root, { recursive: true, force: true, maxRetries: 3 });
});

describe('ReadProtectionService 符号链接边界（PERM-6）', () => {
  test('指向被拦截敏感文件的 junction 路径同样被拒绝', () => {
    const service = new ReadProtectionService();
    service.addBlockedFile(secretFile);

    const result = service.checkReadAccess(join(linkDir, '.env'));

    expect(result.allowed).toBe(false);
    expect(result.reason).toContain('敏感配置文件');
  });

  test('普通未拦截文件仍允许读取', () => {
    const service = new ReadProtectionService();
    const okFile = join(realDir, 'normal.txt');
    writeFileSync(okFile, 'ok');

    expect(service.checkReadAccess(okFile).allowed).toBe(true);
  });
});
