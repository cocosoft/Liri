// MIT License
// Copyright (c) 2026 190615273@qq.com

/**
 * P1-4（2026-12-19）：图片输入计入上下文预算/压缩估算。
 *
 * 此前 `multimodal` 独立字段完全未计、`toolResultImages` 未计、OpenAI content parts 会把
 * base64 当文本长度估算；现按保守单图 `IMAGE_TOKEN_ESTIMATE` 计入。
 */

import { describe, expect, it } from 'bun:test';
import {
  IMAGE_TOKEN_ESTIMATE,
  estimateMessageTokens,
  estimateMessagesTokens,
} from '@modules/tokenBudget/tokenizer/TokenEstimator';
import { estimateMessageTokenCount } from '@modules/tokenBudget/TokenBudgetController';

const IMAGE_PART = {
  type: 'image_url',
  image_url: { url: `data:image/png;base64,${'A'.repeat(200_000)}` },
};

describe('TokenEstimator · 图片 token 计入预算（P1-4）', () => {
  it('multimodal 图片块按单图保守估算计入', () => {
    const base = { role: 'user', content: '请看图片' };
    const withImage = {
      ...base,
      multimodal: [{ type: 'text', text: '请看图片' }, IMAGE_PART],
    };
    expect(
      estimateMessagesTokens([withImage]) - estimateMessagesTokens([base])
    ).toBe(IMAGE_TOKEN_ESTIMATE);
  });

  it('toolResultImages 引用按图数量计入', () => {
    const base = { role: 'tool', content: '已读取图片' };
    const withRefs = {
      ...base,
      toolResultImages: [{ path: 'a.png' }, { path: 'b.png' }],
    };
    expect(
      estimateMessagesTokens([withRefs]) - estimateMessagesTokens([base])
    ).toBe(2 * IMAGE_TOKEN_ESTIMATE);
  });

  it('OpenAI content parts：计 text + 固定图片估算，不把 base64 当文本编码', () => {
    const tokens = estimateMessageTokens({
      role: 'user',
      content: [{ type: 'text', text: 'hi' }, IMAGE_PART],
    });
    expect(tokens).toBeGreaterThanOrEqual(IMAGE_TOKEN_ESTIMATE);
    expect(tokens).toBeLessThan(IMAGE_TOKEN_ESTIMATE + 100);
  });

  it('TokenBudgetController.estimateMessageTokenCount 同步计入图片', () => {
    expect(
      estimateMessageTokenCount({ content: 'x', multimodal: [IMAGE_PART] })
    ).toBe(1 + IMAGE_TOKEN_ESTIMATE);
    expect(
      estimateMessageTokenCount({
        content: 'x',
        toolResultImages: [{ path: 'a.png' }],
      })
    ).toBe(1 + IMAGE_TOKEN_ESTIMATE);
    expect(
      estimateMessageTokenCount({
        content: [{ type: 'text', text: 'x' }, IMAGE_PART],
      })
    ).toBe(1 + IMAGE_TOKEN_ESTIMATE);
  });
});
