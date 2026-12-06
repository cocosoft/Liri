/**
 * 2026-12-06（真机 `session_mxaxhbevc6e723c708`）：`image_generate` 的 aspectRatio 归一化。
 *
 * 现场：模型传 `aspectRatio:"9:16"`，provider 完全忽略该字段，返回 1024×1024 方形图，
 * 工具却报 success ⇒ 两张图作废。本文件钉住纯函数的换算口径：
 * 1024² 面积等比、宽高各自对齐 64 的倍数。
 */
import { describe, expect, it } from 'bun:test';
import { normalizeImageSize } from '../../../packages/tool-media/src/tool-media/ImageGenerateTool/ImageGenerateTool';

describe('normalizeImageSize：aspectRatio → 显式 size', () => {
  it('常用比例换算为对齐 64 的尺寸', () => {
    expect(normalizeImageSize({ aspectRatio: '1:1' })).toBe('1024x1024');
    expect(normalizeImageSize({ aspectRatio: '9:16' })).toBe('768x1344');
    expect(normalizeImageSize({ aspectRatio: '16:9' })).toBe('1344x768');
    expect(normalizeImageSize({ aspectRatio: '4:3' })).toBe('1152x896');
  });

  it('无 aspectRatio ⇒ 原样返回 size（不臆造）', () => {
    expect(normalizeImageSize({ size: '512x512' })).toBe('512x512');
    expect(normalizeImageSize({})).toBeUndefined();
  });

  it('非法 / 零值比例 ⇒ 回退到传入的 size', () => {
    expect(normalizeImageSize({ aspectRatio: '9x16', size: '1024x1024' })).toBe(
      '1024x1024'
    );
    expect(normalizeImageSize({ aspectRatio: '0:16' })).toBeUndefined();
  });

  it('aspectRatio 优先于 size', () => {
    expect(normalizeImageSize({ aspectRatio: '9:16', size: '1024x1024' })).toBe(
      '768x1344'
    );
  });
});
