/**
 * Issue #1510：ImageUrlHelper 的扩展名集合必须统一包含 bmp/svg，
 * toDisplayUrl/toDisplayUrlOrNull/repairAll 都能处理 SVG 与 BMP 图片链接。
 */
import { describe, it, expect } from 'bun:test';
import { ImageUrlHelper } from '../../../packages/tool-media/src/tool-media/ImageUrlHelper';

describe('ImageUrlHelper bmp/svg 扩展名（Issue #1510）', () => {
  it('toDisplayUrl 与 toDisplayUrlOrNull 支持 svg/bmp', () => {
    expect(ImageUrlHelper.toDisplayUrl('/tmp/icon.svg')).toBe(
      '/v1/images/static/media/icon.svg'
    );
    expect(ImageUrlHelper.toDisplayUrl('E:\\imgs\\pic.bmp')).toBe(
      '/v1/images/static/media/pic.bmp'
    );
    expect(ImageUrlHelper.toDisplayUrlOrNull('/tmp/icon.svg')).toBe(
      '/v1/images/static/media/icon.svg'
    );
    expect(ImageUrlHelper.toDisplayUrlOrNull('E:\\imgs\\pic.bmp')).toBe(
      '/v1/images/static/media/pic.bmp'
    );
  });

  it('repairAll 修复 svg/bmp，同时保留 png 与外部 URL', () => {
    const input = [
      '![icon](/tmp/icon.svg)',
      'E:\\imgs\\pic.bmp',
      '![png](/tmp/a.png)',
      '![ext](https://example.com/a.png)',
      '![data](data:image/png;base64,AAAA)',
    ].join('\n');
    const output = ImageUrlHelper.repairAll(input);

    expect(output).toContain('![icon](/v1/images/static/media/icon.svg)');
    expect(output).toContain('/v1/images/static/media/pic.bmp');
    expect(output).toContain('![png](/v1/images/static/media/a.png)');
    expect(output).toContain('![ext](https://example.com/a.png)');
    expect(output).toContain('![data](data:image/png;base64,AAAA)');
  });
});
