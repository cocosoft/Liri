/**
 * CanvasTool import 栅格格式/常规文件校验回归（issue #2380）。
 */
import { afterAll, describe, expect, it } from 'bun:test';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { CanvasTool } from '@openliri/tool-media';

const TINY_PNG = Buffer.from(
  'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==',
  'base64'
);
const dir = mkdtempSync(join(tmpdir(), 'canvas-import-validation-'));
const svgPath = join(dir, 'icon.svg');
const txtPath = join(dir, 'note.txt');
const pngPath = join(dir, 'ok.png');
const subDir = join(dir, 'sub');
writeFileSync(svgPath, '<svg xmlns="http://www.w3.org/2000/svg"></svg>');
writeFileSync(txtPath, 'not an image');
writeFileSync(pngPath, TINY_PNG);
mkdirSync(subDir);

afterAll(() => {
  rmSync(dir, { recursive: true, force: true });
});

async function importSrc(src: string) {
  return new CanvasTool().execute(
    { action: 'import', elements: [{ type: 'image', x: 0, y: 0, src }] },
    {} as never
  );
}

describe('CanvasTool import 校验（issue #2380）', () => {
  it('拒绝 SVG/txt/目录/不存在文件，合法 PNG 成功', async () => {
    for (const bad of [svgPath, txtPath, subDir, join(dir, 'missing.png')]) {
      const res = await importSrc(bad);
      expect(res.success).toBe(false);
      expect((res.data as { canvasId?: string } | undefined)?.canvasId).toBe(
        undefined
      );
    }

    const ok = await importSrc(pngPath);
    expect(ok.success).toBe(true);
    expect(
      (ok.data as { canvasId?: string } | undefined)?.canvasId
    ).toBeTruthy();
  });
});
