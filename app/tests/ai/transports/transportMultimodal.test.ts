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
import { AnthropicFormatter } from '../../../src/ai/formatters/AnthropicFormatter.js';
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

describe('MessagesApiTransport tool_result 图片块（T-11 Phase B1）', () => {
  const t = new MessagesApiTransport();
  t.enableCaching = false;

  it('tool + multimodal 图片 ⇒ tool_result content 为 text/image 块数组', () => {
    const out = t.convertMessages([
      {
        role: 'tool',
        content: '渲染结果',
        tool_call_id: 'tc-1',
        multimodal: [
          { type: 'text', text: '渲染结果' },
          {
            type: 'image_url',
            image_url: { url: 'data:image/png;base64,DDDD' },
          },
        ],
      },
    ]);
    expect(out).toEqual([
      {
        role: 'user',
        content: [
          {
            type: 'tool_result',
            tool_use_id: 'tc-1',
            content: [
              { type: 'text', text: '渲染结果' },
              {
                type: 'image',
                source: {
                  type: 'base64',
                  media_type: 'image/png',
                  data: 'DDDD',
                },
              },
            ],
          },
        ],
      },
    ]);
  });

  it('tool 无 multimodal ⇒ content 仍为字符串（逐字节回归）', () => {
    const out = t.convertMessages([
      { role: 'tool', content: '纯文本', tool_call_id: 'tc-2' },
    ]);
    expect(JSON.stringify(out)).toBe(
      '[{"role":"user","content":[{"type":"tool_result","tool_use_id":"tc-2","content":"纯文本"}]}]'
    );
  });
});

describe('AnthropicFormatter tool_result 图片块（T-11 Phase B1）', () => {
  const f = new AnthropicFormatter();

  it('tool 消息带 multimodal ⇒ tool_result content 为块数组', () => {
    const res = f.formatMessages([
      {
        role: 'tool',
        content: '结果',
        tool_call_id: 'tc-1',
        multimodal: [
          { type: 'text', text: '结果' },
          {
            type: 'image_url',
            image_url: { url: 'data:image/jpeg;base64,EEEE' },
          },
        ],
      },
    ]);
    expect(JSON.stringify(res.messages)).toBe(
      '[{"role":"user","content":[{"type":"tool_result","tool_use_id":"tc-1","content":[{"type":"text","text":"结果"},{"type":"image","source":{"type":"base64","media_type":"image/jpeg","data":"EEEE"}}]}]}]'
    );
  });

  it('tool_result 无 multimodal ⇒ content 保持字符串（回归）', () => {
    const res = f.formatMessages([
      {
        role: 'tool',
        content: '',
        tool_call_id: 'tc-2',
        tool_result: {
          tool_call_id: 'tc-2',
          content: '纯文本',
          is_error: false,
        },
      },
    ]);
    expect(JSON.stringify(res.messages)).toBe(
      '[{"role":"user","content":[{"type":"tool_result","tool_use_id":"tc-2","content":"纯文本","is_error":false}]}]'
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
