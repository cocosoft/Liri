/**
 * Issue #1326：ImageDownloader.handleFileUri 必须正确解析 file:// URI（含编码字符/POSIX 绝对路径），
 * 并执行 maxSize 与图片格式校验。
 */
import { describe, it, expect } from 'bun:test';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { ImageDownloader } from '../../../packages/tool-media/src/tool-media/ImageDownloader';
import type { ImageDownloadResult } from '../../../packages/tool-media/src/tool-media/ImageDownloader';

const TINY_PNG = Buffer.from(
  'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==',
  'base64'
);

async function settle(
  promise: Promise<ImageDownloadResult>
): Promise<ImageDownloadResult | Error> {
  return promise.then(
    (result) => result,
    (error) => error as Error
  );
}

describe('ImageDownloader file URI 校验（Issue #1326）', () => {
  it('含空格/中文的 PNG file URI 正确解码并成功读取', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'img-file-uri-'));
    const file = join(dir, 'my image 图.png');
    writeFileSync(file, TINY_PNG);
    try {
      const uri = pathToFileURL(file).href;
      const result = await new ImageDownloader().download(uri);
      expect(result.mimeType).toBe('image/png');
      expect(result.localPath).toBe(fileURLToPath(uri));
      expect(result.size).toBe(TINY_PNG.length);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('超过 maxSize 的 file URI 被拒绝', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'img-file-uri-big-'));
    const file = join(dir, 'image.png');
    writeFileSync(file, TINY_PNG);
    try {
      const outcome = await settle(
        new ImageDownloader({ maxSize: 10 }).download(pathToFileURL(file).href)
      );
      expect(outcome).toBeInstanceOf(Error);
      expect(String((outcome as Error).message)).toMatch(/图片过大|上限/);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('非图片 file URI 被拒绝', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'img-file-uri-txt-'));
    const file = join(dir, 'note.txt');
    writeFileSync(file, 'hello');
    try {
      const outcome = await settle(
        new ImageDownloader().download(pathToFileURL(file).href)
      );
      expect(outcome).toBeInstanceOf(Error);
      expect(String((outcome as Error).message)).toContain(
        '下载内容不是有效的图片格式'
      );
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('不存在的文件报 File not found', async () => {
    const missing = join(
      tmpdir(),
      `issue1326-missing-${Date.now()}-${Math.random().toString(36).slice(2)}.png`
    );
    const outcome = await settle(
      new ImageDownloader().download(pathToFileURL(missing).href)
    );
    expect(outcome).toBeInstanceOf(Error);
    expect(String((outcome as Error).message)).toContain('File not found');
  });
});
