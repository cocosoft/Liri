/**
 * Issue #1392：ImageDownloader 缓存命中必须校验常规文件、大小上限与图片魔数；
 * 损坏/超限缓存应删除并返回 null（触发重新下载），合法缓存正常命中。
 */
import { describe, it, expect } from 'bun:test';
import { createHash } from 'node:crypto';
import { existsSync, mkdirSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { resolveCacheDir } from '@openliri/infra/environment';
import { ImageDownloader } from '../../../packages/tool-media/src/tool-media/ImageDownloader';
import type { ImageDownloadResult } from '../../../packages/tool-media/src/tool-media/ImageDownloader';

const TINY_PNG = Buffer.from(
  'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==',
  'base64'
);

function cachePathFor(url: string): string {
  const dir = join(resolveCacheDir(), 'vision');
  mkdirSync(dir, { recursive: true });
  const hash = createHash('sha256').update(url).digest('hex');
  return join(dir, `${hash}.png`);
}

function checkCache(
  downloader: ImageDownloader,
  url: string
): ImageDownloadResult | null {
  return (
    downloader as unknown as {
      checkCache(url: string): ImageDownloadResult | null;
    }
  ).checkCache(url);
}

function uniqueUrl(tag: string): string {
  return `https://example.com/${tag}-${Date.now()}-${Math.random().toString(36).slice(2)}.png`;
}

describe('ImageDownloader 缓存校验（Issue #1392）', () => {
  it('损坏/非图片缓存返回 null 并删除文件', () => {
    const url = uniqueUrl('corrupt');
    const cachePath = cachePathFor(url);
    writeFileSync(cachePath, 'not-an-image');
    try {
      const result = checkCache(new ImageDownloader(), url);
      expect(result).toBeNull();
      expect(existsSync(cachePath)).toBe(false);
    } finally {
      rmSync(cachePath, { force: true });
    }
  });

  it('超过当前 maxSize 的合法缓存返回 null 并删除文件', () => {
    const url = uniqueUrl('oversize');
    const cachePath = cachePathFor(url);
    writeFileSync(cachePath, TINY_PNG);
    try {
      const result = checkCache(new ImageDownloader({ maxSize: 10 }), url);
      expect(result).toBeNull();
      expect(existsSync(cachePath)).toBe(false);
    } finally {
      rmSync(cachePath, { force: true });
    }
  });

  it('合法缓存正常命中并返回检测 MIME', () => {
    const url = uniqueUrl('valid');
    const cachePath = cachePathFor(url);
    writeFileSync(cachePath, TINY_PNG);
    try {
      const result = checkCache(new ImageDownloader(), url);
      expect(result).not.toBeNull();
      expect(result?.fromCache).toBe(true);
      expect(result?.mimeType).toBe('image/png');
      expect(existsSync(cachePath)).toBe(true);
    } finally {
      rmSync(cachePath, { force: true });
    }
  });
});
