// MIT License
// Copyright (c) 2026 190615273@qq.com

/**
 * A-4：TAOR 消息转换必须透传 `multimodal`（否则工具循环第二轮起图片消失）
 */

import { describe, expect, it } from 'bun:test';
import { ChatOrchestrator } from '../../src/chat/orchestrator/ChatOrchestrator.js';
import type { ContentPart } from '../../src/ai/models/types.js';

const toTaorMessages = (
  ChatOrchestrator.prototype as unknown as {
    _toTaorMessages(
      apiMessages: Record<string, unknown>[]
    ): Array<Record<string, unknown>>;
  }
)._toTaorMessages;

const PARTS: ContentPart[] = [
  { type: 'text', text: '看图' },
  { type: 'image_url', image_url: { url: 'data:image/png;base64,AAAA' } },
];

describe('ChatOrchestrator._toTaorMessages multimodal 透传', () => {
  it('有 multimodal ⇒ 原样带出', () => {
    const out = toTaorMessages.call({}, [
      { role: 'user', content: '看图', multimodal: PARTS },
    ]);
    expect(out[0].multimodal).toEqual(PARTS);
  });

  it('无 multimodal ⇒ 不带该字段（回归）', () => {
    const out = toTaorMessages.call({}, [{ role: 'user', content: '你好' }]);
    expect('multimodal' in out[0]).toBe(false);
    expect(JSON.stringify(out)).toBe('[{"role":"user","content":"你好"}]');
  });
});
