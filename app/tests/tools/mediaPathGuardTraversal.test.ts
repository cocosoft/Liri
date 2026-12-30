/**
 * Issue #1235：MediaPathGuard 路径穿越判定必须按路径段识别，
 * 不能把合法文件名中的连续点（如 report..v2.png）误判为穿越。
 */
import { describe, it, expect } from 'bun:test';
import {
  mkdirSync,
  mkdtempSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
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

  it('允许目录内符号链接/junction 指向外部 ⇒ 拒绝；指向允许目录内 ⇒ 放行（#1887）', () => {
    withTempHome((home) => {
      const media = join(home, 'media');
      const outside = join(home, 'outside');
      mkdirSync(media, { recursive: true });
      mkdirSync(outside, { recursive: true });

      const escapeLink = join(media, 'escape');
      if (makeDirLink(outside, escapeLink)) {
        const escaped = resolveSafePath(join(escapeLink, 'x.png'));
        expect(escaped.valid).toBe(false);
        expect(String(escaped.error)).toContain('不在允许的目录范围内');
      }

      const realInside = join(media, 'real');
      mkdirSync(realInside, { recursive: true });
      const insideLink = join(media, 'alias');
      if (makeDirLink(realInside, insideLink)) {
        expect(resolveSafePath(join(insideLink, 'x.png')).valid).toBe(true);
      }
    });
  });
});

/**
 * Issue #2359：`resolveReadablePath` 原先只对词法路径做黑名单判定，
 * 工作区/临时区内的 junction 指向系统目录时可读到系统文件。
 */
describe('MediaPathGuard 符号链接落点判定（Issue #2359）', () => {
  const systemDir =
    process.platform === 'win32' ? 'C:\\Windows\\System32' : '/etc';
  const systemFileUnder =
    process.platform === 'win32' ? join('drivers', 'etc', 'hosts') : 'passwd';

  it('junction 指向系统目录 ⇒ 读取被拒绝', () => {
    withTempHome((home) => {
      const link = join(home, 'syslink');
      if (!makeDirLink(systemDir, link)) return;
      const result = resolveReadablePath(join(link, systemFileUnder));
      expect(result.valid).toBe(false);
      expect(String(result.error)).toContain('路径包含禁止模式');
    });
  });

  it('junction 指向普通可读目录 ⇒ 仍然放行（不收紧为仅媒体目录）', () => {
    withTempHome((home) => {
      const target = join(home, 'plain');
      mkdirSync(target, { recursive: true });
      writeFileSync(join(target, 'doc.pdf'), 'x');
      const link = join(home, 'plainlink');
      if (!makeDirLink(target, link)) return;
      const result = resolveReadablePath(join(link, 'doc.pdf'));
      expect(result.valid).toBe(true);
      expect(result.path).toBe(resolve(join(link, 'doc.pdf')));
    });
  });
});
