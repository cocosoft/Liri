/**
 * Issue #1371：JPEG 尺寸探测不得受固定 64KB 缓冲限制，
 * SOF 位于大 APP1/EXIF/ICC 段之后时仍应返回正确尺寸。
 */
import { describe, it, expect } from 'bun:test';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { ImageFormatDetector } from '../../../packages/infra/src/media/image/ImageFormatDetector';

const detector = new ImageFormatDetector();

function makeJpeg(width: number, height: number, app1PayloadBytes = 0): Buffer {
  const sof = Buffer.alloc(13);
  sof[0] = 0xff;
  sof[1] = 0xc0; // SOF0
  sof.writeUInt16BE(11, 2); // length
  sof[4] = 8; // precision
  sof.writeUInt16BE(height, 5);
  sof.writeUInt16BE(width, 7);
  sof[9] = 1; // components
  sof[10] = 1;
  sof[11] = 0x11;
  sof[12] = 0;

  const parts: Buffer[] = [Buffer.from([0xff, 0xd8])]; // SOI
  if (app1PayloadBytes > 0) {
    const app1 = Buffer.alloc(4 + app1PayloadBytes);
    app1[0] = 0xff;
    app1[1] = 0xe1;
    app1.writeUInt16BE(app1PayloadBytes + 2, 2);
    parts.push(app1);
  }
  parts.push(sof, Buffer.from([0xff, 0xd9])); // EOI
  return Buffer.concat(parts);
}

function withTempFile<T>(data: Buffer, run: (file: string) => T): T {
  const dir = mkdtempSync(join(tmpdir(), 'issue1371-jpeg-'));
  const file = join(dir, 'image.jpg');
  writeFileSync(file, data);
  try {
    return run(file);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

describe('ImageFormatDetector JPEG 大段尺寸探测（Issue #1371）', () => {
  it('小 JPEG 尺寸正常（回归）', () => {
    const dims = withTempFile(makeJpeg(320, 240), (file) =>
      detector.detectDimensions(file)
    );
    expect(dims).toEqual({ width: 320, height: 240, aspectRatio: 1.33 });
  });

  it('APP1 段使 SOF 位于 64KB 之后仍能返回尺寸', () => {
    const data = makeJpeg(320, 240, 65533);
    expect(data.length).toBeGreaterThan(65536);
    const dims = withTempFile(data, (file) => detector.detectDimensions(file));
    expect(dims).toEqual({ width: 320, height: 240, aspectRatio: 1.33 });
  });

  it('截断/非法 JPEG 返回 null 且不抛异常', () => {
    const truncated = Buffer.from([0xff, 0xd8, 0xff, 0xe1, 0x00, 0x20, 0x00]);
    withTempFile(truncated, (file) => {
      expect(() => detector.detectDimensions(file)).not.toThrow();
      expect(detector.detectDimensions(file)).toBeNull();
    });
  });
});
