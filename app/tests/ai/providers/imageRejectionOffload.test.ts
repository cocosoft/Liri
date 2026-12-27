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
import { AnthropicProvider } from '../../../src/ai/providers/AnthropicProvider.js';
import { ModelPricingService } from '../../../src/ai/models/ModelPricingService.js';
import {
  prepareToolResultImagesForRequest,
  hasProviderVisibleImages,
  stripMultimodalImagesForRetry,
} from '../../../src/ai/toolResultImages.js';
import { isImageInputRejection } from '../../../src/ai/providers/providerCircuitBreaker.js';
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

const toolMessage = (): ChatMessage =>
  ({
    role: 'tool',
    content: '已读取图片：page.png',
    tool_call_id: 'tc-1',
    toolResultImages: [{ path: imgPath, mimeType: 'image/png' }],
  }) as ChatMessage;

const userImageMessage = (): ChatMessage =>
  ({
    role: 'user',
    content: '看一下这张图',
    multimodal: [
      { type: 'text', text: '看一下这张图' },
      {
        type: 'image_url',
        image_url: { url: 'data:image/png;base64,AAAA' },
      },
    ],
  }) as ChatMessage;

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
    `image-rejection-test-${process.pid}-${Date.now()}.png`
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

describe('Phase 11 图片拒绝分类与强制 offload', () => {
  it('isImageInputRejection 只接受明确的图片拒绝语义', () => {
    expect(
      isImageInputRejection(
        400,
        '{"error":{"message":"Invalid image_url: image input is not supported for this model"}}'
      )
    ).toBe(true);
    expect(
      isImageInputRejection(
        400,
        '{"error":{"message":"model does not support vision"}}'
      )
    ).toBe(true);
    expect(isImageInputRejection(400, 'maximum context length exceeded')).toBe(
      false
    );
    expect(isImageInputRejection(500, 'image input not supported')).toBe(false);
  });

  it('forceOffloadAll 剥离全部工具结果图片并发出 provider_rejected 通知', async () => {
    const notices: unknown[] = [];
    const out = await prepareToolResultImagesForRequest(
      [{ role: 'user', content: '看页面' }, assistantToolCall(), toolMessage()],
      'vision-model',
      {
        protocol: 'openai',
        forceOffloadAll: true,
        onImageOffload: (notice) => notices.push(notice),
      }
    );
    const tool = out.find((m) => m.role === 'tool');
    expect(tool?.toolResultImages).toBeUndefined();
    expect(String(tool?.content)).toContain('image_analysis(');
    expect(notices).toHaveLength(1);
    const notice = notices[0] as {
      attached: number;
      omitted: Array<{ path: string; reason: string }>;
    };
    expect(notice.attached).toBe(0);
    expect(notice.omitted).toEqual([
      { path: imgPath, reason: 'provider_rejected' },
    ]);
  });

  it('用户附图检测与剥离：保留文本、移除 image_url 并附占位通知', () => {
    const messages = [userImageMessage()];
    expect(hasProviderVisibleImages(messages)).toBe(true);
    const notices: unknown[] = [];
    const stripped = stripMultimodalImagesForRetry(messages, {
      protocol: 'openai',
      model: 'vision-model',
      onImageOffload: (notice) => notices.push(notice),
    });
    expect(JSON.stringify(stripped)).not.toContain('image_url');
    expect(JSON.stringify(stripped)).toContain('图片未随请求发送');
    expect(notices).toHaveLength(1);
    expect((notices[0] as { omitted: unknown[] }).omitted).toEqual([
      { path: 'inline-image', reason: 'provider_rejected' },
    ]);
  });

  it('OpenAIProvider.chat：用户仅附图被拒绝后第二次请求无图片并成功', async () => {
    mockVision(['vision']);
    const bodies: Array<Record<string, unknown>> = [];
    globalThis.fetch = (async (_url: string, init?: RequestInit) => {
      bodies.push(JSON.parse(String(init?.body ?? '{}')));
      if (bodies.length === 1) {
        return new Response(
          JSON.stringify({
            error: {
              message: 'Invalid image_url: image input is not supported',
            },
          }),
          { status: 400, headers: { 'content-type': 'application/json' } }
        );
      }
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
    const notices: unknown[] = [];
    const provider = new OpenAIProvider({
      providerId: 'test-openai-compat',
      displayName: 'DeepSeek',
      defaultBaseUrl: 'https://api.deepseek.test',
      defaultModel: 'vision-model',
    });
    const result = await provider.chat([userImageMessage()], {
      onImageOffload: (notice) => notices.push(notice),
    });
    expect(result.content).toBe('ok');
    expect(bodies).toHaveLength(2);
    const second = JSON.stringify(bodies[1]?.messages);
    expect(second).not.toContain('image_url');
    expect(second).toContain('图片未随请求发送');
    expect(notices).toHaveLength(1);
  });

  it('AnthropicProvider.chat：用户仅附图被拒绝后第二次请求无图片块并成功', async () => {
    mockVision(['vision']);
    const bodies: Array<Record<string, unknown>> = [];
    globalThis.fetch = (async (_url: string, init?: RequestInit) => {
      bodies.push(JSON.parse(String(init?.body ?? '{}')));
      if (bodies.length === 1) {
        return new Response(
          JSON.stringify({
            type: 'error',
            error: {
              type: 'invalid_request_error',
              message: 'image input is not supported for this model',
            },
          }),
          { status: 400, headers: { 'content-type': 'application/json' } }
        );
      }
      return new Response(
        JSON.stringify({
          id: 'msg_test',
          type: 'message',
          role: 'assistant',
          model: 'vision-model',
          content: [{ type: 'text', text: 'ok' }],
          stop_reason: 'end_turn',
          usage: { input_tokens: 1, output_tokens: 1 },
        }),
        { status: 200, headers: { 'content-type': 'application/json' } }
      );
    }) as unknown as typeof fetch;
    const notices: unknown[] = [];
    const provider = new AnthropicProvider({
      providerId: 'test-anthropic',
      displayName: 'Anthropic',
      defaultBaseUrl: 'https://api.anthropic.test',
      defaultModel: 'vision-model',
    });
    const result = await provider.chat([userImageMessage()], {
      onImageOffload: (notice) => notices.push(notice),
    });
    expect(result.content).toBe('ok');
    expect(bodies).toHaveLength(2);
    expect(JSON.stringify(bodies[1]?.messages)).not.toContain('image_url');
    expect(JSON.stringify(bodies[1]?.messages)).toContain('图片未随请求发送');
    expect(notices).toHaveLength(1);
  });

  it('OpenAIProvider.chat：图片被拒绝后第二次请求无图片并成功', async () => {
    mockVision(['vision']);
    const bodies: Array<Record<string, unknown>> = [];
    globalThis.fetch = (async (_url: string, init?: RequestInit) => {
      bodies.push(JSON.parse(String(init?.body ?? '{}')));
      if (bodies.length === 1) {
        return new Response(
          JSON.stringify({
            error: {
              message: 'Invalid image_url: image input is not supported',
            },
          }),
          { status: 400, headers: { 'content-type': 'application/json' } }
        );
      }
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
    const notices: unknown[] = [];
    const provider = new OpenAIProvider({
      providerId: 'test-openai-compat',
      displayName: 'DeepSeek',
      defaultBaseUrl: 'https://api.deepseek.test',
      defaultModel: 'vision-model',
    });
    const result = await provider.chat(
      [{ role: 'user', content: '看页面' }, assistantToolCall(), toolMessage()],
      { onImageOffload: (notice) => notices.push(notice) }
    );
    expect(result.content).toBe('ok');
    expect(bodies).toHaveLength(2);
    const secondMessages = bodies[1]?.messages as Array<{
      role: string;
      content: string;
    }>;
    expect(
      secondMessages.some(
        (m) => m.role === 'user' && m.content.includes('image_url')
      )
    ).toBe(false);
    expect(secondMessages[2]?.content).toContain('image_analysis(');
    expect(notices).toHaveLength(1);
  });

  it('OpenAIProvider.chatStream：首包前图片被拒绝后重试无图片流并成功', async () => {
    mockVision(['vision']);
    const bodies: Array<Record<string, unknown>> = [];
    globalThis.fetch = (async (_url: string, init?: RequestInit) => {
      bodies.push(JSON.parse(String(init?.body ?? '{}')));
      if (bodies.length === 1) {
        return new Response(
          JSON.stringify({
            error: {
              message: 'Invalid image_url: image input is not supported',
            },
          }),
          { status: 400, headers: { 'content-type': 'application/json' } }
        );
      }
      return new Response(
        'data: {"choices":[{"delta":{"content":"ok"},"finish_reason":"stop"}]}\n\ndata: [DONE]\n\n',
        { status: 200, headers: { 'content-type': 'text/event-stream' } }
      );
    }) as unknown as typeof fetch;
    const provider = new OpenAIProvider({
      providerId: 'test-openai-compat',
      displayName: 'DeepSeek',
      defaultBaseUrl: 'https://api.deepseek.test',
      defaultModel: 'vision-model',
    });
    const gen = provider.chatStream([
      { role: 'user', content: '看页面' },
      assistantToolCall(),
      toolMessage(),
    ]);
    let step = await gen.next();
    while (!step.done) step = await gen.next();
    expect(step.value.content).toBe('ok');
    expect(bodies).toHaveLength(2);
    expect(
      (bodies[1]?.messages as Array<{ role: string; content: string }>).some(
        (m) => m.role === 'user' && m.content.includes('image_url')
      )
    ).toBe(false);
  });

  it('AnthropicProvider.chatStream：首包前图片被拒绝后重试无图片流并成功', async () => {
    mockVision(['vision']);
    const bodies: Array<Record<string, unknown>> = [];
    globalThis.fetch = (async (_url: string, init?: RequestInit) => {
      bodies.push(JSON.parse(String(init?.body ?? '{}')));
      if (bodies.length === 1) {
        return new Response(
          JSON.stringify({
            type: 'error',
            error: {
              type: 'invalid_request_error',
              message: 'image input is not supported for this model',
            },
          }),
          { status: 400, headers: { 'content-type': 'application/json' } }
        );
      }
      const sse = [
        'event: message_start',
        'data: {"type":"message_start","message":{"usage":{"input_tokens":1,"output_tokens":0}}}',
        '',
        'event: content_block_delta',
        'data: {"type":"content_block_delta","index":0,"delta":{"type":"text_delta","text":"ok"}}',
        '',
        'event: message_delta',
        'data: {"type":"message_delta","delta":{"stop_reason":"end_turn"},"usage":{"input_tokens":1,"output_tokens":1}}',
        '',
        'event: message_stop',
        'data: {"type":"message_stop"}',
        '',
        '',
      ].join('\n');
      return new Response(sse, {
        status: 200,
        headers: { 'content-type': 'text/event-stream' },
      });
    }) as unknown as typeof fetch;
    const provider = new AnthropicProvider({
      providerId: 'test-anthropic',
      displayName: 'Anthropic',
      defaultBaseUrl: 'https://api.anthropic.test',
      defaultModel: 'vision-model',
    });
    const gen = provider.chatStream([
      { role: 'user', content: '看页面' },
      toolMessage(),
    ]);
    let step = await gen.next();
    while (!step.done) step = await gen.next();
    expect(step.value.content).toBe('ok');
    expect(bodies).toHaveLength(2);
    expect(JSON.stringify(bodies[1]?.messages)).not.toContain('image_url');
  });

  it('AnthropicProvider.chat：图片被拒绝后第二次请求无 image 块并成功', async () => {
    mockVision(['vision']);
    const bodies: Array<Record<string, unknown>> = [];
    globalThis.fetch = (async (_url: string, init?: RequestInit) => {
      bodies.push(JSON.parse(String(init?.body ?? '{}')));
      if (bodies.length === 1) {
        return new Response(
          JSON.stringify({
            type: 'error',
            error: {
              type: 'invalid_request_error',
              message: 'image input is not supported for this model',
            },
          }),
          { status: 400, headers: { 'content-type': 'application/json' } }
        );
      }
      return new Response(
        JSON.stringify({
          id: 'msg_test',
          type: 'message',
          role: 'assistant',
          model: 'vision-model',
          content: [{ type: 'text', text: 'ok' }],
          stop_reason: 'end_turn',
          usage: { input_tokens: 1, output_tokens: 1 },
        }),
        { status: 200, headers: { 'content-type': 'application/json' } }
      );
    }) as unknown as typeof fetch;
    const notices: unknown[] = [];
    const provider = new AnthropicProvider({
      providerId: 'test-anthropic',
      displayName: 'Anthropic',
      defaultBaseUrl: 'https://api.anthropic.test',
      defaultModel: 'vision-model',
    });
    const result = await provider.chat(
      [{ role: 'user', content: '看页面' }, toolMessage()],
      { onImageOffload: (notice) => notices.push(notice) }
    );
    expect(result.content).toBe('ok');
    expect(bodies).toHaveLength(2);
    const secondMessages = bodies[1]?.messages as Array<{
      role: string;
      content: unknown;
    }>;
    expect(JSON.stringify(secondMessages)).not.toContain('"type":"image"');
    expect(JSON.stringify(secondMessages)).not.toContain('image_url');
    expect(JSON.stringify(secondMessages)).toContain('image_analysis(');
    expect(notices).toHaveLength(1);
  });
});
