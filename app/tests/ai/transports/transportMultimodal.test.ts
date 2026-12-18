// MIT License
// Copyright (c) 2026 190615273@qq.com

/**
 * A-5：Transport 多模态图片序列化契约
 *
 * 锁定：OpenAI 兼容 / Anthropic Messages / Gemini 三家协议按各自格式下发图片；
 * 无 multimodal 时输出与改造前逐字节一致（回归护栏）。
 */

import { describe, expect, it } from 'bun:test';
import { ChatCompletionsTransport } from '../../../src/ai/transports/ChatCompletionsTransport.js';
import { MessagesApiTransport } from '../../../src/ai/transports/AnthropicMessagesTransport.js';
import { GeminiTransport } from '../../../src/ai/transports/GeminiTransport.js';
import { TransportProviderAdapter } from '../../../src/ai/transports/TransportProviderAdapter.js';
import type { ContentPart } from '../../../src/ai/models/types.js';

const PARTS: ContentPart[] = [
  { type: 'text', text: '看图' },
  { type: 'image_url', image_url: { url: 'data:image/png;base64,AAAA' } },
];

describe('ChatCompletionsTransport 多模态', () => {
  const t = new ChatCompletionsTransport();

  it('text + image_url ⇒ OpenAI 多模态数组', () => {
    const out = t.convertMessages([
      { role: 'user', content: '看图', multimodal: PARTS },
    ]);
    expect(out[0]).toEqual({
      role: 'user',
      content: [
        { type: 'text', text: '看图' },
        { type: 'image_url', image_url: { url: 'data:image/png;base64,AAAA' } },
      ],
    });
  });

  it('无 multimodal ⇒ JSON 逐字节不变（回归）', () => {
    const out = t.convertMessages([{ role: 'user', content: '你好' }]);
    expect(JSON.stringify(out)).toBe('[{"role":"user","content":"你好"}]');
  });
});

describe('MessagesApiTransport 多模态', () => {
  const t = new MessagesApiTransport();
  t.enableCaching = false;

  it('text + data URL ⇒ text 块 + base64 image 块', () => {
    const out = t.convertMessages([
      {
        role: 'user',
        content: '看图',
        multimodal: [
          { type: 'text', text: '看图' },
          {
            type: 'image_url',
            image_url: { url: 'data:image/jpeg;base64,BBBB' },
          },
        ],
      },
    ]);
    expect(out).toEqual([
      {
        role: 'user',
        content: [
          { type: 'text', text: '看图' },
          {
            type: 'image',
            source: {
              type: 'base64',
              media_type: 'image/jpeg',
              data: 'BBBB',
            },
          },
        ],
      },
    ]);
  });

  it('http URL 图片保守忽略，text 块仍保留', () => {
    const out = t.convertMessages([
      {
        role: 'user',
        content: '看图',
        multimodal: [
          { type: 'text', text: '看图' },
          {
            type: 'image_url',
            image_url: { url: 'https://example.com/a.png' },
          },
        ],
      },
    ]);
    expect(out).toEqual([
      { role: 'user', content: [{ type: 'text', text: '看图' }] },
    ]);
  });

  it('无 multimodal ⇒ JSON 逐字节不变（回归）', () => {
    const out = t.convertMessages([{ role: 'user', content: '你好' }]);
    expect(JSON.stringify(out)).toBe(
      '[{"role":"user","content":[{"type":"text","text":"你好"}]}]'
    );
  });
});

describe('GeminiTransport 多模态', () => {
  const t = new GeminiTransport();

  it('text + data URL ⇒ text part + inline_data part', () => {
    const out = t.convertMessages([
      {
        role: 'user',
        content: '看图',
        multimodal: [
          { type: 'text', text: '看图' },
          {
            type: 'image_url',
            image_url: { url: 'data:image/webp;base64,CCCC' },
          },
        ],
      },
    ]);
    expect(out).toEqual([
      {
        role: 'user',
        parts: [
          { text: '看图' },
          {
            inline_data: { mime_type: 'image/webp', data: 'CCCC' },
          },
        ],
      },
    ]);
  });

  it('无 multimodal ⇒ JSON 逐字节不变（回归）', () => {
    const out = t.convertMessages([{ role: 'user', content: '你好' }]);
    expect(JSON.stringify(out)).toBe(
      '[{"role":"user","parts":[{"text":"你好"}]}]'
    );
  });
});

describe('TransportProviderAdapter.extractMessages 透传', () => {
  function capture(
    messages: Array<Record<string, unknown>>
  ): Array<Record<string, unknown>> {
    let captured: Array<Record<string, unknown>> = [];
    const adapter = new TransportProviderAdapter({
      buildRequest: (params: { messages: Array<Record<string, unknown>> }) => {
        captured = params.messages;
        return {};
      },
    } as never);
    adapter.buildRequest({
      model: 'm',
      messages: messages as never,
    });
    return captured;
  }

  it('有 multimodal 原样带出', () => {
    const out = capture([{ role: 'user', content: '看图', multimodal: PARTS }]);
    expect(out[0].multimodal).toEqual(PARTS);
  });

  it('无 multimodal 不写字段（JSON 与改造前逐字节一致）', () => {
    const out = capture([{ role: 'user', content: '你好' }]);
    expect('multimodal' in out[0]).toBe(false);
    expect(JSON.stringify(out)).toBe('[{"role":"user","content":"你好"}]');
  });
});
