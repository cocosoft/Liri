// MIT License
// Copyright (c) 2026 190615273@qq.com

/**
 * T-11 Phase B1 / P0-1（2026-12-19）：OpenAI 兼容 Provider 工具结果图片接线快照
 *
 * 锁定：
 * - vision 模型 + 工具结果图片 ⇒ tool 消息保持纯文本，批次末尾追加带 `image_url`
 *   data URI 的 user 消息（OpenAI 兼容协议 tool content 不能是数组）；
 * - 未声明 vision ⇒ 不追加图片消息，文本回落（含可照抄的 image_analysis 提示）。
 */

import {
  afterAll,
  afterEach,
  beforeAll,
  describe,
  expect,
  it,
  spyOn,
} from 'bun:test';
import { mkdirSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { resolveTempDir } from '@openliri/infra/environment';

import { OpenAIProvider } from '../../../src/ai/providers/OpenAIProvider.js';
import { ModelPricingService } from '../../../src/ai/models/ModelPricingService.js';
import type { ChatMessage } from '../../../src/ai/models/types.js';

const TINY_PNG = Buffer.from(
  'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAusB9Wl2nH0AAAAASUVORK5CYII=',
  'base64'
);

const originalFetch = globalThis.fetch;
let imgPath = '';
const spies: Array<{ mockRestore: () => void }> = [];

function mockVision(capabilities: string[]): void {
  spies.push(
    spyOn(ModelPricingService.prototype, 'initialize').mockResolvedValue(
      undefined
    )
  );
  spies.push(
    spyOn(ModelPricingService.prototype, 'getPricing').mockResolvedValue({
      capabilities,
    } as never)
  );
}

function makeProvider(model: string): OpenAIProvider {
  return new OpenAIProvider({
    providerId: 'test-openai-compat',
    displayName: 'DeepSeek',
    defaultBaseUrl: 'https://api.deepseek.test',
    defaultModel: model,
  });
}

function stubJsonFetch(): { bodies: Array<Record<string, unknown>> } {
  const bodies: Array<Record<string, unknown>> = [];
  globalThis.fetch = (async (_url: string, init?: RequestInit) => {
    bodies.push(JSON.parse(String(init?.body ?? '{}')));
    return new Response(
      JSON.stringify({
        id: 'chatcmpl_test',
        choices: [
          {
            finish_reason: 'stop',
            message: { role: 'assistant', content: 'ok' },
          },
        ],
        usage: { prompt_tokens: 1, completion_tokens: 1, total_tokens: 2 },
      }),
      { status: 200, headers: { 'content-type': 'application/json' } }
    );
  }) as unknown as typeof fetch;
  return { bodies };
}

const TOOL_TEXT = '已读取图片：page.png';

const toolMessage = (images?: ChatMessage['toolResultImages']): ChatMessage =>
  ({
    role: 'tool',
    content: TOOL_TEXT,
    tool_call_id: 'tc-1',
    ...(images ? { toolResultImages: images } : {}),
  }) as ChatMessage;

/** 工具消息的前置 assistant(tool_calls) 声明（否则 transport 按孤立工具结果剥离） */
const assistantToolCall = (): ChatMessage =>
  ({
    role: 'assistant',
    content: '',
    tool_calls: [
      {
        id: 'tc-1',
        type: 'function',
        function: { name: 'file_read', arguments: '{}' },
      },
    ],
  }) as unknown as ChatMessage;

beforeAll(() => {
  const tempRoot = resolveTempDir();
  mkdirSync(tempRoot, { recursive: true });
  imgPath = join(
    tempRoot,
    `openai-tool-images-test-${process.pid}-${Date.now()}.png`
  );
  writeFileSync(imgPath, TINY_PNG);
});

afterAll(() => {
  rmSync(imgPath, { force: true });
});

afterEach(() => {
  globalThis.fetch = originalFetch;
  while (spies.length > 0) spies.pop()!.mockRestore();
});

describe('OpenAIProvider 工具结果图片请求快照', () => {
  it('vision 模型：tool 消息纯文本 + 批次后追加带图 user 消息', async () => {
    mockVision(['vision']);
    const { bodies } = stubJsonFetch();
    const provider = makeProvider('vision-model');

    await provider.chat([
      { role: 'user', content: '看页面' },
      assistantToolCall(),
      toolMessage([{ path: imgPath, mimeType: 'image/png' }]),
    ]);

    expect(bodies).toHaveLength(1);
    const body = bodies[0]!;
    expect('toolResultImages' in body).toBe(false);
    const messages = body.messages as Array<{
      role: string;
      content: unknown;
    }>;
    expect(messages.map((m) => m.role)).toEqual([
      'user',
      'assistant',
      'tool',
      'user',
    ]);

    const toolMsg = messages[2]!;
    expect(toolMsg.content).toBe(TOOL_TEXT);

    const followMsg = messages[3]!;
    expect(Array.isArray(followMsg.content)).toBe(true);
    const parts = followMsg.content as Array<{
      type: string;
      text?: string;
      image_url?: { url: string };
    }>;
    expect(parts.some((p) => p.type === 'image_url')).toBe(true);
    const imagePart = parts.find((p) => p.type === 'image_url')!;
    expect(imagePart.image_url?.url).toBe(
      `data:image/png;base64,${TINY_PNG.toString('base64')}`
    );
    expect(
      parts.some((p) => p.type === 'text' && p.text?.includes(imgPath))
    ).toBe(true);
  });

  it('未声明 vision：不追加图片消息，文本回落含可照抄提示', async () => {
    mockVision(['streaming']);
    const { bodies } = stubJsonFetch();
    const provider = makeProvider('text-model');

    await provider.chat([
      assistantToolCall(),
      toolMessage([{ path: imgPath, mimeType: 'image/png' }]),
    ]);

    const messages = bodies[0]!.messages as Array<{
      role: string;
      content: unknown;
    }>;
    expect(messages.map((m) => m.role)).toEqual(['assistant', 'tool']);
    expect(typeof messages[1]!.content).toBe('string');
    expect(messages[1]!.content as string).toContain('image_analysis(');
  });
});
