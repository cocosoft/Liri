/**
 * Issue #1235：MediaPathGuard 路径穿越判定必须按路径段识别，
 * 不能把合法文件名中的连续点（如 report..v2.png）误判为穿越。
 */
import { describe, it, expect } from 'bun:test';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  getManagedMediaAllowedDirs,
  resolveSafePath,
} from '@openliri/tool-media';
import { resolveReadablePath } from '@openliri/tool-media/MediaPathGuard';
import {
  getUserDataDirOverride,
  setUserDataDirOverride,
} from '@openliri/infra/environment';

const originalOverride = getUserDataDirOverride();

function withTempHome(run: (home: string) => void): void {
  const home = mkdtempSync(join(tmpdir(), 'media-guard-dots-'));
  setUserDataDirOverride(home);
  try {
    run(home);
  } finally {
    setUserDataDirOverride(originalOverride);
    rmSync(home, { recursive: true, force: true });
  }
}

describe('MediaPathGuard 路径穿越判定（Issue #1235）', () => {
  it('允许目录内合法文件名/目录名含 .. 不被误拒', () => {
    withTempHome((home) => {
      expect(getManagedMediaAllowedDirs()).toContain(join(home, 'media'));
      expect(resolveSafePath(join(home, 'media', 'report..v2.png')).valid).toBe(
        true
      );
      expect(
        resolveSafePath(join(home, 'media', 'notes..draft', 'img.png')).valid
      ).toBe(true);
      expect(resolveReadablePath(join(tmpdir(), 'a..b.png')).valid).toBe(true);
    });
  });

  it('真实穿越、尾部 .. 段与 URL 编码穿越仍被拒绝并标注路径穿越', () => {
    withTempHome((home) => {
      const base = join(home, 'media');
      const escaped = resolveSafePath(`${base}/../../secret.png`);
      expect(escaped.valid).toBe(false);
      expect(String(escaped.error)).toContain('路径穿越');

      const tailDotDot = resolveSafePath(`${base}/sub/..`);
      expect(tailDotDot.valid).toBe(false);
      expect(String(tailDotDot.error)).toContain('路径穿越');

      const encoded = resolveReadablePath('/tmp/%2e%2e%2fsecret');
      expect(encoded.valid).toBe(false);
      expect(String(encoded.error)).toContain('路径穿越');
    });
  });

  it('系统目录黑名单仍然生效', () => {
    expect(resolveReadablePath('/etc/passwd').valid).toBe(false);
    expect(resolveSafePath('/etc/passwd').valid).toBe(false);
  });
});
