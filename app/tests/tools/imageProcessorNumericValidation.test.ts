/**
 * ImageProcessor resize/adjust 数值参数校验回归（issue #2346）。
 */
import { afterAll, describe, expect, it } from 'bun:test';
import { existsSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { imageProcessor } from '@openliri/infra/media/image/ImageProcessor';

const TINY_PNG = Buffer.from(
  'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==',
  'base64'
);
const dir = mkdtempSync(join(tmpdir(), 'img-numeric-'));
const input = join(dir, 'in.png');
writeFileSync(input, TINY_PNG);

afterAll(() => {
  rmSync(dir, { recursive: true, force: true });
});

describe('ImageProcessor 数值校验（issue #2346）', () => {
  it('resize 拒绝非法 maxWidth/maxHeight/quality 且不写盘', async () => {
    const badOptions = [
      { maxWidth: -1 },
      { maxWidth: 0 },
      { maxWidth: Number.NaN },
      { maxWidth: Infinity },
      { maxWidth: 10.5 },
      { maxHeight: '20' as never },
      { quality: Number.NaN },
      { quality: 0 },
      { quality: 101 },
      { quality: 1.5 },
    ];
    for (const [i, options] of badOptions.entries()) {
      const out = join(dir, `resize-bad-${i}.png`);
      const r = await imageProcessor.resize(input, out, options as never);
      expect(r.success).toBe(false);
      expect(String(r.error)).toMatch(/maxWidth|maxHeight|quality/);
      expect(existsSync(out)).toBe(false);
    }
    const okOut = join(dir, 'resize-ok.png');
    const ok = await imageProcessor.resize(input, okOut, { maxWidth: 10 });
    expect(ok.success).toBe(true);
  });

  it('adjust 拒绝非法 brightness/contrast/saturation/gamma 且允许 contrast=0', async () => {
    const badOptions = [
      { brightness: Number.NaN },
      { brightness: -1 },
      { brightness: Infinity },
      { saturation: -2 },
      { contrast: Number.NaN },
      { contrast: -1 },
      { gamma: 0 },
      { gamma: Number.NaN },
    ];
    for (const [i, options] of badOptions.entries()) {
      const out = join(dir, `adjust-bad-${i}.png`);
      const r = await imageProcessor.adjust(input, out, options as never);
      expect(r.success).toBe(false);
      expect(String(r.error)).toMatch(/brightness|contrast|saturation|gamma/);
      expect(existsSync(out)).toBe(false);
    }
    for (const options of [{ contrast: 0 }, { saturation: 0 }]) {
      const r = await imageProcessor.adjust(
        input,
        join(dir, `zero-${Object.keys(options)[0]}.png`),
        options
      );
      expect(r.success).toBe(true);
    }
  });
});
