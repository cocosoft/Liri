/**
 * 2026-12-06（真机 `session_mxaxhbevc6e723c708`）：`image_generate` 的 aspectRatio 归一化。
 *
 * 现场：模型传 `aspectRatio:"9:16"`，provider 完全忽略该字段，返回 1024×1024 方形图，
 * 工具却报 success ⇒ 两张图作废。本文件钉住纯函数的换算口径：
 * 1024² 面积等比、宽高各自对齐 64 的倍数。
 */
import { describe, expect, it } from 'bun:test';
import {
  describePixelLimitViolation,
  normalizeImageSize,
} from '../../../packages/tool-media/src/tool-media/ImageGenerateTool/ImageGenerateTool';
import {
  IMAGE_GENERATION_COUNT_MAX,
  IMAGE_GENERATION_COUNT_MIN,
  IMAGE_GENERATION_COUNT_OPTIONS,
} from '@shared/constants/imageGeneration';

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

describe('生图参数双端契约（媒体页 ↔ 对话工具）', () => {
  it('媒体页张数选项都落在工具允许范围内', () => {
    expect(IMAGE_GENERATION_COUNT_OPTIONS.length).toBeGreaterThan(0);
    expect(new Set(IMAGE_GENERATION_COUNT_OPTIONS).size).toBe(
      IMAGE_GENERATION_COUNT_OPTIONS.length
    );
    for (const count of IMAGE_GENERATION_COUNT_OPTIONS) {
      expect(count).toBeGreaterThanOrEqual(IMAGE_GENERATION_COUNT_MIN);
      expect(count).toBeLessThanOrEqual(IMAGE_GENERATION_COUNT_MAX);
    }
  });

  it('媒体页常用比例经唯一换算后不超过 2,073,600 像素', () => {
    const pixelLimit = 2073600;
    for (const ratio of ['1:1', '16:9', '9:16', '2:3', '3:2', '21:9']) {
      const size = normalizeImageSize({ aspectRatio: ratio });
      expect(size).toBeDefined();
      const [w, h] = size!.split('x').map(Number);
      expect(w * h).toBeLessThanOrEqual(pixelLimit);
      expect(w % 64).toBe(0);
      expect(h % 64).toBe(0);
    }
  });
});

describe('describePixelLimitViolation：调用前像素上限预检', () => {
  it('真机 1088x1920（2,088,960）超过 2,073,600 ⇒ 可行动错误', () => {
    const message = describePixelLimitViolation({
      size: '1088x1920',
      maxPixels: 2073600,
      model: 'Z-Image',
    });

    expect(message).toBeDefined();
    expect(message).toContain('1088x1920');
    expect(message).toContain('2088960');
    expect(message).toContain('2073600');
    expect(message).toContain('Z-Image');
    expect(message).toContain('已取消本次生成');
  });

  it('未超限 / 未配置上限 / 尺寸不可解析 ⇒ 不拦截', () => {
    expect(
      describePixelLimitViolation({
        size: '1024x1024',
        maxPixels: 2073600,
        model: 'm',
      })
    ).toBeNull();
    expect(
      describePixelLimitViolation({
        size: '4096x4096',
        maxPixels: 0,
        model: 'm',
      })
    ).toBeNull();
    expect(
      describePixelLimitViolation({
        size: 'not-a-size',
        maxPixels: 100,
        model: 'm',
      })
    ).toBeNull();
  });
});
