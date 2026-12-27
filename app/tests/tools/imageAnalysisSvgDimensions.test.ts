/**
 * Issue #1402：SVG 尺寸只能解析根 <svg> 标签属性，
 * 不能把子元素 width/height 或嵌套 viewBox 当作画布尺寸。
 */
import { describe, it, expect } from 'bun:test';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { ImageAnalysisTool } from '../../../packages/tool-media/src/tool-media/ImageAnalysisTool';

interface MetaResult {
  metadata: { width?: number; height?: number };
}

async function metadataForSvg(
  content: string
): Promise<MetaResult['metadata']> {
  const dir = mkdtempSync(join(tmpdir(), 'img-svg-dims-'));
  const file = join(dir, 'icon.svg');
  writeFileSync(file, content, 'utf-8');
  try {
    const result = await new ImageAnalysisTool().execute(
      { action: 'metadata', inputPath: file },
      {} as never
    );
    expect(result.success).toBe(true);
    return (result.data as MetaResult).metadata;
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

describe('ImageAnalysis SVG 根尺寸解析（Issue #1402）', () => {
  it('根 svg 无尺寸时不误取子元素 width/height', async () => {
    const metadata = await metadataForSvg(
      '<svg xmlns="http://www.w3.org/2000/svg"><rect width="120" height="80" fill="#000" /></svg>'
    );
    expect(metadata.width).toBeUndefined();
    expect(metadata.height).toBeUndefined();
  });

  it('根 svg 无 viewBox 时不误取嵌套 symbol 的 viewBox', async () => {
    const metadata = await metadataForSvg(
      '<svg xmlns="http://www.w3.org/2000/svg"><symbol viewBox="0 0 10 10"></symbol></svg>'
    );
    expect(metadata.width).toBeUndefined();
    expect(metadata.height).toBeUndefined();
  });

  it('根 svg 的 viewBox 与 width/height 仍正常解析', async () => {
    const fromViewBox = await metadataForSvg(
      '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 32 16"><rect width="1" height="1" /></svg>'
    );
    expect(fromViewBox.width).toBe(32);
    expect(fromViewBox.height).toBe(16);

    const fromSize = await metadataForSvg(
      '<svg xmlns="http://www.w3.org/2000/svg" width="64" height="48"><rect width="1" height="1" /></svg>'
    );
    expect(fromSize.width).toBe(64);
    expect(fromSize.height).toBe(48);
  });
});
