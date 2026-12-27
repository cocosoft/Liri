/**
 * Issue #1456：ImageDownloader 缓存命中必须沿用调用方 traceId，
 * 不得重新生成随机 traceId 导致链路追踪断链。
 */
import { describe, it, expect } from 'bun:test';
import { createHash } from 'node:crypto';
import { mkdirSync, rmSync, writeFileSync } from 'node:fs';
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
  url: string,
  traceId: string
): ImageDownloadResult | null {
  return (
    downloader as unknown as {
      checkCache(url: string, traceId: string): ImageDownloadResult | null;
    }
  ).checkCache(url, traceId);
}

function uniqueUrl(tag: string): string {
  return `https://example.com/${tag}-${Date.now()}-${Math.random().toString(36).slice(2)}.png`;
}

describe('ImageDownloader 缓存 traceId（Issue #1456）', () => {
  it('缓存命中沿用调用方 traceId', () => {
    const url = uniqueUrl('trace');
    const cachePath = cachePathFor(url);
    writeFileSync(cachePath, TINY_PNG);
    try {
      const cached = checkCache(new ImageDownloader(), url, 'trace-abc');
      expect(cached).not.toBeNull();
      expect(cached?.fromCache).toBe(true);
      expect(cached?.traceId).toBe('trace-abc');
    } finally {
      rmSync(cachePath, { force: true });
    }
  });

  it('缓存未命中返回 null', () => {
    const url = uniqueUrl('miss');
    const cached = checkCache(new ImageDownloader(), url, 'trace-miss');
    expect(cached).toBeNull();
  });
});
