/**
 * Canvas 背景色/quality/image src 安全校验回归
 * （issue #2437 / #2345 / #2342）。
 */
import { afterAll, describe, expect, it } from 'bun:test';
import { existsSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { CanvasTool } from '@openliri/tool-media';
import { hexToRgba } from '../../../packages/tool-media/src/tool-media/CanvasInstance';

const TINY_PNG = Buffer.from(
  'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==',
  'base64'
);
const dir = mkdtempSync(join(tmpdir(), 'canvas-security-'));
const pngPath = join(dir, 'ok.png');
const svgPath = join(dir, 'icon.svg');
const txtPath = join(dir, 'note.txt');
writeFileSync(pngPath, TINY_PNG);
writeFileSync(svgPath, '<svg xmlns="http://www.w3.org/2000/svg"></svg>');
writeFileSync(txtPath, 'text');

afterAll(() => {
  rmSync(dir, { recursive: true, force: true });
});

describe('Canvas hex 背景色（issue #2345）', () => {
  it('严格解析 3/4/6/8 位 hex，非法值拒绝创建', async () => {
    expect(hexToRgba('#fff')).toEqual({ r: 255, g: 255, b: 255, alpha: 1 });
    expect(hexToRgba('#ff000080')).toMatchObject({
      r: 255,
      g: 0,
      b: 0,
    });
    expect(hexToRgba('#ff000080').alpha).toBeCloseTo(128 / 255, 5);
    expect(hexToRgba('#f008').alpha).toBeCloseTo(0x88 / 255, 5);
    expect(() => hexToRgba('#gggggg')).toThrow(/backgroundColor/i);
    expect(() => hexToRgba('red')).toThrow(/backgroundColor/i);

    const tool = new CanvasTool();
    for (const bg of ['#gggggg', 'red', '#12']) {
      const res = await tool.execute(
        { action: 'create', width: 10, height: 10, backgroundColor: bg },
        {} as never
      );
      expect(res.success).toBe(false);
      expect(String(res.error)).toMatch(/backgroundColor/i);
    }
  });
});

describe('Canvas export quality（issue #2342）', () => {
  it('非法 quality 在渲染前失败且不写盘', async () => {
    const tool = new CanvasTool();
    const created = await tool.execute(
      { action: 'create', width: 10, height: 10 },
      {} as never
    );
    const canvasId = (created.data as { canvasId: string }).canvasId;
    const out = join(dir, 'quality.png');
    for (const quality of [Number.NaN, 150, -5, 1.5, '90' as never]) {
      const res = await tool.execute(
        {
          action: 'export',
          canvasId,
          format: 'jpeg',
          quality,
          outputPath: out,
        },
        {} as never
      );
      expect(res.success).toBe(false);
      expect(String(res.error)).toMatch(/quality/i);
      expect(existsSync(out)).toBe(false);
    }
    const ok = await tool.execute(
      {
        action: 'export',
        canvasId,
        format: 'jpeg',
        quality: 1,
        outputPath: out,
      },
      {} as never
    );
    expect(ok.success).toBe(true);
  });
});

describe('Canvas draw/text image src 白名单（issue #2437）', () => {
  it('拒绝越界/非栅格 image 元素，合法 png 可 draw 并 export', async () => {
    const tool = new CanvasTool();
    for (const src of [svgPath, txtPath, join(dir, 'missing.png')]) {
      const created = await tool.execute(
        { action: 'create', width: 20, height: 20 },
        {} as never
      );
      const canvasId = (created.data as { canvasId: string }).canvasId;
      const res = await tool.execute(
        {
          action: 'draw',
          canvasId,
          elements: [{ type: 'image', x: 0, y: 0, width: 10, height: 10, src }],
        },
        {} as never
      );
      expect(res.success).toBe(false);
    }

    const created = await tool.execute(
      { action: 'create', width: 20, height: 20 },
      {} as never
    );
    const canvasId = (created.data as { canvasId: string }).canvasId;
    const draw = await tool.execute(
      {
        action: 'draw',
        canvasId,
        elements: [
          { type: 'image', x: 0, y: 0, width: 10, height: 10, src: pngPath },
        ],
      },
      {} as never
    );
    expect(draw.success).toBe(true);
    const out = join(dir, 'drawn.png');
    const exp = await tool.execute(
      { action: 'export', canvasId, format: 'png', outputPath: out },
      {} as never
    );
    expect(exp.success).toBe(true);
    expect(existsSync(out)).toBe(true);
  });
});
