/**
 * Issue #1389：compare 在图片尺寸无法探测时必须如实报告 unknown，
 * 不能因 undefined === undefined 误报 Dimensions: Identical。
 */
import { describe, it, expect } from 'bun:test';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { ImageAnalysisTool } from '../../../packages/tool-media/src/tool-media/ImageAnalysisTool';

const TINY_PNG = Buffer.from(
  'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==',
  'base64'
);

function makeZeroDimensionPng(): Buffer {
  const buf = Buffer.alloc(24);
  Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]).copy(buf, 0);
  buf.writeUInt32BE(0, 16);
  buf.writeUInt32BE(0, 20);
  return buf;
}

describe('ImageAnalysisTool compare 未知尺寸（Issue #1389）', () => {
  it('两张尺寸无法探测的图片不得报 Dimensions: Identical', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'img-compare-unknown-'));
    try {
      const a = join(dir, 'a.png');
      const b = join(dir, 'b.png');
      writeFileSync(a, makeZeroDimensionPng());
      writeFileSync(b, makeZeroDimensionPng());
      const result = await new ImageAnalysisTool().execute(
        { action: 'compare', inputPath: a, comparePath: b },
        {} as never
      );
      expect(result.success).toBe(true);
      const comparison = (
        result.data as {
          comparison: { sameDimensions: boolean; dimensionDiff: string };
        }
      ).comparison;
      expect(comparison.sameDimensions).toBe(false);
      expect(comparison.dimensionDiff).toContain('unknown');
      expect(String(result.output)).not.toContain('Dimensions: Identical');
      expect(String(result.output)).toContain('Dimensions unknown');
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('负向对照：同尺寸正常 PNG 仍报 Dimensions: Identical', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'img-compare-same-'));
    try {
      const a = join(dir, 'a.png');
      const b = join(dir, 'b.png');
      writeFileSync(a, TINY_PNG);
      writeFileSync(b, TINY_PNG);
      const result = await new ImageAnalysisTool().execute(
        { action: 'compare', inputPath: a, comparePath: b },
        {} as never
      );
      expect(result.success).toBe(true);
      const comparison = (
        result.data as { comparison: { sameDimensions: boolean } }
      ).comparison;
      expect(comparison.sameDimensions).toBe(true);
      expect(String(result.output)).toContain('Dimensions: Identical');
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});
