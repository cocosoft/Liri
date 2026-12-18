// MIT License
// Copyright (c) 2026 190615273@qq.com

/**
 * T-11 Phase B1（2026-12-18）：AnthropicProvider 请求构建层接线快照
 *
 * 锁定能力门真实接入请求路径：
 * - vision 模型 + 工具结果图片 ⇒ 请求体 tool_result.content 为 text/image 块数组（base64 来自受管文件）；
 * - 未声明 vision / 无图片 ⇒ 请求体与现状逐字节一致（文本回落，不出现图片块/内部字段）。
 * 说明：本机无真实 Anthropic API key，仅请求快照单测，不代表真机验收。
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

import { AnthropicProvider } from '../../../src/ai/providers/AnthropicProvider.js';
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

function makeProvider(model: string): AnthropicProvider {
  return new AnthropicProvider({
    providerId: 'test-anthropic',
    displayName: 'Anthropic',
    defaultBaseUrl: 'https://api.anthropic.test',
    defaultModel: model,
  });
}

function stubJsonFetch(model: string): {
  bodies: Array<Record<string, unknown>>;
} {
  const bodies: Array<Record<string, unknown>> = [];
  globalThis.fetch = (async (_url: string, init?: RequestInit) => {
    bodies.push(JSON.parse(String(init?.body ?? '{}')));
    return new Response(
      JSON.stringify({
        id: 'msg_test',
        type: 'message',
        role: 'assistant',
        model,
        content: [{ type: 'text', text: 'ok' }],
        stop_reason: 'end_turn',
        usage: { input_tokens: 1, output_tokens: 1 },
      }),
      { status: 200, headers: { 'content-type': 'application/json' } }
    );
  }) as unknown as typeof fetch;
  return { bodies };
}

// 与 document_render 实际文本一致：自带 image_analysis 提示 ⇒ 不支持路由剥离图片后文本不变
const TOOL_TEXT =
  '渲染结果\n可用 image_analysis(inputPath="x", action="vision")';

const toolMessage = (images?: ChatMessage['toolResultImages']): ChatMessage =>
  ({
    role: 'tool',
    content: TOOL_TEXT,
    tool_call_id: 'tc-1',
    ...(images ? { toolResultImages: images } : {}),
  }) as ChatMessage;

beforeAll(() => {
  const tempRoot = resolveTempDir();
  mkdirSync(tempRoot, { recursive: true });
  imgPath = join(tempRoot, `b1-provider-test-${process.pid}-${Date.now()}.png`);
  writeFileSync(imgPath, TINY_PNG);
});

afterAll(() => {
  rmSync(imgPath, { force: true });
});

afterEach(() => {
  globalThis.fetch = originalFetch;
  while (spies.length > 0) spies.pop()!.mockRestore();
});

describe('AnthropicProvider 工具结果图片请求快照', () => {
  it('vision 模型：tool_result.content 转 text/image 块数组（base64 来自受管文件）', async () => {
    mockVision(['vision']);
    const { bodies } = stubJsonFetch('vision-model');
    const provider = makeProvider('vision-model');

    await provider.chat([
      { role: 'user', content: '看页面' },
      toolMessage([{ path: imgPath, mimeType: 'image/png' }]),
    ]);

    expect(bodies).toHaveLength(1);
    const body = bodies[0]!;
    expect('toolResultImages' in body).toBe(false);
    const messages = body.messages as Array<{
      role: string;
      content: Array<{
        type: string;
        tool_use_id?: string;
        content?: unknown;
      }>;
    }>;
    const toolResult = messages
      .flatMap((m) => m.content)
      .find((b) => b.type === 'tool_result');
    // 末尾 tool_result 允许带既有缓存断点（cache_control），只断言图片块结构
    expect(toolResult).toMatchObject({
      type: 'tool_result',
      tool_use_id: 'tc-1',
      content: [
        { type: 'text', text: TOOL_TEXT },
        {
          type: 'image',
          source: {
            type: 'base64',
            media_type: 'image/png',
            data: TINY_PNG.toString('base64'),
          },
        },
      ],
    });
  });

  it('未声明 vision：剥离图片，请求体与无图片基线逐字节一致', async () => {
    mockVision(['streaming']);
    const { bodies } = stubJsonFetch('text-model');
    const provider = makeProvider('text-model');

    await provider.chat([toolMessage([{ path: imgPath }])]);
    await provider.chat([toolMessage()]);

    expect(bodies).toHaveLength(2);
    expect(JSON.stringify(bodies[0])).toBe(JSON.stringify(bodies[1]));
    const content = (
      bodies[0]!.messages as Array<{ content: Array<{ content: unknown }> }>
    )[0]!.content[0]!.content;
    expect(content).toBe(TOOL_TEXT);
  });

  it('vision 模型但消息无图片：请求体不变（无图片块）', async () => {
    mockVision(['vision']);
    const { bodies } = stubJsonFetch('vision-model');
    const provider = makeProvider('vision-model');

    await provider.chat([toolMessage()]);

    const content = (
      bodies[0]!.messages as Array<{ content: Array<{ content: unknown }> }>
    )[0]!.content[0]!.content;
    expect(content).toBe(TOOL_TEXT);
  });

  it('流式路径同样经过能力门（stream=true 且 tool_result 含图片块）', async () => {
    mockVision(['vision']);
    const bodies: Array<Record<string, unknown>> = [];
    globalThis.fetch = (async (_url: string, init?: RequestInit) => {
      bodies.push(JSON.parse(String(init?.body ?? '{}')));
      const encoder = new TextEncoder();
      const body = new ReadableStream<Uint8Array>({
        start(controller) {
          controller.enqueue(
            encoder.encode(
              'event: message_stop\ndata: {"type":"message_stop"}\n'
            )
          );
          controller.close();
        },
      });
      return new Response(body, {
        status: 200,
        headers: { 'content-type': 'text/event-stream' },
      });
    }) as unknown as typeof fetch;
    const provider = makeProvider('vision-model');

    const gen = provider.chatStream([
      toolMessage([{ path: imgPath, mimeType: 'image/png' }]),
    ]);
    let next = await gen.next();
    while (!next.done) next = await gen.next();

    expect(bodies).toHaveLength(1);
    expect(bodies[0]!.stream).toBe(true);
    const messages = bodies[0]!.messages as Array<{
      content: Array<{ type: string; content?: unknown }>;
    }>;
    const toolResult = messages[0]!.content.find(
      (b) => b.type === 'tool_result'
    );
    expect(Array.isArray(toolResult?.content)).toBe(true);
  });
});
