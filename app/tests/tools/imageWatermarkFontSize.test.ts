/**
 * ImageProcessor.watermark fontSize 参数校验回归（issue #2459）。
 */
import { afterAll, beforeAll, describe, expect, it } from 'bun:test';
import sharp from 'sharp';
import { existsSync, mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { imageProcessor } from '@openliri/infra/media/image/ImageProcessor';

const dir = mkdtempSync(join(tmpdir(), 'watermark-fontsize-'));
const input = join(dir, 'base.png');

beforeAll(async () => {
  await sharp({
    create: {
      width: 160,
      height: 90,
      channels: 3,
      background: { r: 255, g: 255, b: 255 },
    },
  })
    .png()
    .toFile(input);
});

afterAll(() => {
  rmSync(dir, { recursive: true, force: true });
});

describe('ImageProcessor.watermark fontSize（issue #2459）', () => {
  it('非法 fontSize 在写盘前失败，不创建输出文件', async () => {
    for (const [idx, fontSize] of (
      [-10, 0, Number.NaN, Infinity, '20' as never] as unknown[]
    ).entries()) {
      const out = join(dir, `bad-${idx}.png`);
      const result = await imageProcessor.watermark(input, out, {
        text: 'hello',
        fontSize: fontSize as number,
      });
      expect(result.success).toBe(false);
      expect(String(result.error)).toContain('fontSize');
      expect(existsSync(out)).toBe(false);
    }
  });

  it('合法 fontSize 与缺省值正常成功', async () => {
    const out1 = join(dir, 'ok-20.png');
    const r1 = await imageProcessor.watermark(input, out1, {
      text: 'hello',
      fontSize: 20,
    });
    expect(r1.success).toBe(true);
    expect(existsSync(out1)).toBe(true);

    const out2 = join(dir, 'ok-default.png');
    const r2 = await imageProcessor.watermark(input, out2, { text: 'hello' });
    expect(r2.success).toBe(true);
    expect(existsSync(out2)).toBe(true);
  });
});
