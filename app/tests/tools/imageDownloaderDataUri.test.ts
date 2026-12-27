/**
 * Issue #1320：ImageDownloader.handleDataUri 必须与 HTTP 路径同样执行大小上限与图片格式校验，
 * 且 data URI 声明的 MIME 不得影响缓存文件名（防路径穿越）。
 */
import { describe, it, expect, afterEach } from 'bun:test';
import { existsSync, rmSync } from 'node:fs';
import { basename, dirname } from 'node:path';
import { ImageDownloader } from '../../../packages/tool-media/src/tool-media/ImageDownloader';
import type { ImageDownloadResult } from '../../../packages/tool-media/src/tool-media/ImageDownloader';

const TINY_PNG = Buffer.from(
  'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==',
  'base64'
);
const createdPaths: string[] = [];

afterEach(() => {
  for (const file of createdPaths.splice(0)) {
    rmSync(file, { force: true });
  }
});

function pngDataUri(mime = 'image/png'): string {
  return `data:${mime};base64,${TINY_PNG.toString('base64')}`;
}

async function settle(
  promise: Promise<ImageDownloadResult>
): Promise<ImageDownloadResult | Error> {
  return promise.then(
    (result) => {
      createdPaths.push(result.localPath);
      return result;
    },
    (error) => error as Error
  );
}

describe('ImageDownloader data URI 校验（Issue #1320）', () => {
  it('合法 PNG data URI 成功并落盘到 vision 缓存目录', async () => {
    const result = await new ImageDownloader().download(pngDataUri());
    createdPaths.push(result.localPath);

    expect(result.mimeType).toBe('image/png');
    expect(existsSync(result.localPath)).toBe(true);
    expect(basename(result.localPath)).toMatch(/^[a-f0-9]{64}\.png$/);
    expect(basename(dirname(result.localPath))).toBe('vision');
  });

  it('超过 maxSize 的 data URI 被拒绝', async () => {
    const downloader = new ImageDownloader({ maxSize: 10 });
    const outcome = await settle(downloader.download(pngDataUri()));

    expect(outcome).toBeInstanceOf(Error);
    expect(String((outcome as Error).message)).toMatch(/图片过大|上限/);
  });

  it('非图片 data URI 被拒绝', async () => {
    const downloader = new ImageDownloader();
    const outcome = await settle(
      downloader.download('data:text/plain;base64,SGVsbG8=')
    );

    expect(outcome).toBeInstanceOf(Error);
    expect(String((outcome as Error).message)).toContain(
      '下载内容不是有效的图片格式'
    );
  });

  it('恶意 MIME 不能导致缓存路径穿越，mimeType 取实际检测结果', async () => {
    const downloader = new ImageDownloader();
    const malicious = pngDataUri('image/..\\..\\..\\evil');
    const result = await downloader.download(malicious);
    createdPaths.push(result.localPath);

    expect(result.mimeType).toBe('image/png');
    expect(basename(result.localPath)).toMatch(/^[a-f0-9]{64}\.png$/);
    expect(basename(dirname(result.localPath))).toBe('vision');
  });
});
