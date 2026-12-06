// MIT License
// Copyright (c) 2026 190615273@qq.com

/**
 * B2（2026-12-06，INV-EC-O2）：图片工具的**参数/结果护栏**。
 *
 * 真机 `session_mxaxhbevc6e723c708` 暴露两类"归因撒谎"：
 *  ① 生图空产出（无图 / URL 全空）被统一报成 `All generated images failed security checks`；
 *  ② vision 通道返回空描述时仍返回 `success: true`，模型只能盲猜图片内容。
 */
import { describe, expect, it } from 'bun:test';

import { describeEmptyImageOutcome } from '../../../packages/tool-media/src/tool-media/ImageGenerateTool/ImageGenerateTool';
import { isEmptyVisionDescription } from '../../../packages/tool-media/src/tool-media/ImageAnalysisTool';

describe('describeEmptyImageOutcome：生图空产出如实归因', () => {
  it('URL 全空 ⇒ 明确"URL 均为空或无效"，不得谎称安全检查拦截', () => {
    const message = describeEmptyImageOutcome({
      returnedCount: 2,
      invalidUrlCount: 2,
      provider: 'siliconflow',
    });

    expect(message).toContain('URL 均为空或无效');
    expect(message).not.toContain('安全检查拦截');
    expect(message).not.toContain('failed security checks');
  });

  it('完全没返回图 ⇒ 明确"未返回任何图片"', () => {
    const message = describeEmptyImageOutcome({
      returnedCount: 0,
      invalidUrlCount: 0,
      provider: 'siliconflow',
    });

    expect(message).toContain('未返回任何图片');
    expect(message).not.toContain('failed security checks');
  });
});

describe('isEmptyVisionDescription：视觉空结果不得当成功', () => {
  it('空串 / 纯空白 / 非字符串 ⇒ 判空', () => {
    expect(isEmptyVisionDescription('')).toBe(true);
    expect(isEmptyVisionDescription('   \n\t')).toBe(true);
    expect(isEmptyVisionDescription(undefined)).toBe(true);
    expect(isEmptyVisionDescription(null)).toBe(true);
  });

  it('非空描述 ⇒ 不判空', () => {
    expect(isEmptyVisionDescription('一只猫坐在窗台上')).toBe(false);
  });
});
