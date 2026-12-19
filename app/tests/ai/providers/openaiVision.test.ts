// MIT License
// Copyright (c) 2026 190615273@qq.com

/**
 * 视觉分析空结果回归（2026-12-19 真机：`deepseek-v4-flash` 读文档页时思考过程耗尽
 * `max_tokens=1024`，`finish_reason=length` 且 `content=''`，上层误报"模型不支持图片"）。
 *
 * 锁定三点：
 * 1. 未显式传 maxTokens 时默认下发 4096（给思考 + 正文留足预算）；
 * 2. 截断导致正文为空 ⇒ 如实返回 success:false + 可行动错误（不再 success:true + ''）；
 * 3. 正常返回正文 ⇒ 原样解析，且显式 maxTokens 优先生效。
 */

import { afterEach, describe, expect, it } from 'bun:test';

import { OpenAIProvider } from '../../../src/ai/providers/OpenAIProvider.js';

const realFetch = globalThis.fetch;

const PARAMS = {
  imageBuffer: Buffer.from([0xff, 0xd8, 0xff, 0xd9]),
  mimeType: 'image/jpeg',
  model: 'test-vision-model',
  prompt: '请转写图片里的文字',
};

function makeProvider(): OpenAIProvider {
  return new OpenAIProvider({
    providerId: 'test-openai',
    displayName: 'OpenAI',
    defaultBaseUrl: 'https://api.openai.com/v1',
  });
}

function stubJson(payload: unknown): {
  lastBody: () => Record<string, unknown> | undefined;
} {
  let body: Record<string, unknown> | undefined;
  globalThis.fetch = (async (_url: unknown, init?: RequestInit) => {
    body = JSON.parse(String(init?.body ?? '{}')) as Record<string, unknown>;
    return new Response(JSON.stringify(payload), {
      status: 200,
      headers: { 'content-type': 'application/json' },
    });
  }) as unknown as typeof fetch;
  return { lastBody: () => body };
}

afterEach(() => {
  globalThis.fetch = realFetch;
});

describe('OpenAIProvider.analyzeImage · 视觉空结果与预算', () => {
  it('默认 max_tokens=4096，正常返回正文', async () => {
    const stub = stubJson({
      model: 'test-vision-model',
      choices: [
        {
          finish_reason: 'stop',
          message: { content: '### 页面转写\n\n表格内容' },
        },
      ],
    });

    const result = await makeProvider().analyzeImage(PARAMS);

    expect(result.success).toBe(true);
    expect(result.description).toBe('### 页面转写\n\n表格内容');
    expect(stub.lastBody()?.max_tokens).toBe(4096);
  });

  it('显式 maxTokens 优先', async () => {
    const stub = stubJson({
      choices: [{ finish_reason: 'stop', message: { content: '描述' } }],
    });

    await makeProvider().analyzeImage({ ...PARAMS, maxTokens: 2048 });

    expect(stub.lastBody()?.max_tokens).toBe(2048);
  });

  it('思考耗尽预算导致截断且正文为空 ⇒ 如实失败，不再返回 success:true + 空描述', async () => {
    stubJson({
      choices: [
        {
          finish_reason: 'length',
          message: { content: '', reasoning_content: '让我仔细看看这张图…' },
        },
      ],
      usage: {
        completion_tokens: 4096,
        completion_tokens_details: { reasoning_tokens: 4096 },
      },
    });

    const result = await makeProvider().analyzeImage(PARAMS);

    expect(result.success).toBe(false);
    expect(result.description).toBe('');
    expect(result.error).toContain('finish_reason=length');
    expect(result.error).toContain('max_tokens=4096');
    expect(result.error).toContain('思考过程消耗 4096 tokens');
  });
});
