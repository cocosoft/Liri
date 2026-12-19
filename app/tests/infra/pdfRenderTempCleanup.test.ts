/**
 * OFF-12（2026-12-19）：成功页临时产物 TTL 清理回归。
 */
import { describe, expect, it, beforeAll, afterAll } from 'bun:test';
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  rmSync,
  utimesSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { cleanupExpiredPdfRenderPages } from '@openliri/infra/media/pdf/PdfPageExtractor';

describe('PDF 渲染临时目录 TTL 清理（OFF-12）', () => {
  let home = '';
  let prevHome: string | undefined;

  beforeAll(() => {
    prevHome = process.env.LIRI_HOME;
    home = mkdtempSync(join(tmpdir(), 'pdf-temp-ttl-'));
    process.env.LIRI_HOME = home;
  });

  afterAll(() => {
    if (prevHome === undefined) delete process.env.LIRI_HOME;
    else process.env.LIRI_HOME = prevHome;
    rmSync(home, { recursive: true, force: true });
  });

  it('仅删除超过 TTL 的旧目录，保留新鲜目录', () => {
    const base = join(home, 'temp', 'pdf-pages');
    const oldDir = join(base, 'old-run');
    const freshDir = join(base, 'fresh-run');
    mkdirSync(oldDir, { recursive: true });
    mkdirSync(freshDir, { recursive: true });

    const now = Date.now();
    const twoDaysAgo = new Date(now - 48 * 60 * 60 * 1000);
    utimesSync(oldDir, twoDaysAgo, twoDaysAgo);

    const removed = cleanupExpiredPdfRenderPages(24 * 60 * 60 * 1000, now);
    expect(removed).toBe(1);
    expect(existsSync(oldDir)).toBe(false);
    expect(existsSync(freshDir)).toBe(true);
  });

  it('目录不存在时返回 0（不抛错）', () => {
    const otherHome = mkdtempSync(join(tmpdir(), 'pdf-temp-empty-'));
    process.env.LIRI_HOME = otherHome;
    try {
      expect(cleanupExpiredPdfRenderPages()).toBe(0);
    } finally {
      process.env.LIRI_HOME = home;
      rmSync(otherHome, { recursive: true, force: true });
    }
  });
});
