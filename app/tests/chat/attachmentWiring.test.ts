// MIT License
// Copyright (c) 2026 190615273@qq.com

/**
 * A-3：两条 chat 路径的图片直连接线 + 压缩后 multimodal 保留
 *
 * 非流式：`prepareApiMessages`（sendMessageFlow）
 * 流式：`StreamPipeline.registerImages`
 * 压缩：`compactionOrchestrator.compact` 后本轮 user 消息的 multimodal 仍在
 */

import { afterEach, describe, expect, it, spyOn } from 'bun:test';
import { mkdir, mkdtemp, rm, truncate, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { ModelPricingService, providerRegistry } from '@modules/ai';
import { resolveOutputDir } from '@openliri/infra/environment';
import { prepareApiMessages } from '../../src/chat/orchestrator/sendMessageFlow.js';
import { StreamPipeline } from '../../src/chat/pipeline/StreamPipeline.js';
import { compactionOrchestrator } from '../../src/context/compaction/CompactionOrchestrator.js';
import type { ChatMessage, ContentPart } from '../../src/ai/models/types.js';

const MB = 1024 * 1024;
const TINY_PNG = Buffer.from(
  'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+/p9sAAAAASUVORK5CYII=',
  'base64'
);
const PARTS: ContentPart[] = [
  { type: 'text', text: '看图' },
  { type: 'image_url', image_url: { url: 'data:image/png;base64,AAAA' } },
];

let pricingSpy: ReturnType<typeof spyOn> | null = null;
let providerSpy: ReturnType<typeof spyOn> | null = null;
const tempDirs: string[] = [];

function mockModel(vision: boolean): void {
  pricingSpy = spyOn(
    ModelPricingService.prototype,
    'getPricing'
  ).mockResolvedValue({ capabilities: vision ? ['vision'] : [] } as never);
  providerSpy = spyOn(
    providerRegistry,
    'resolveModelToProviderId'
  ).mockReturnValue('openai');
}

async function makeTempDir(prefix: string): Promise<string> {
  const dir = await mkdtemp(path.join(tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

afterEach(async () => {
  pricingSpy?.mockRestore();
  pricingSpy = null;
  providerSpy?.mockRestore();
  providerSpy = null;
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop()!;
    await rm(dir, { recursive: true, force: true });
  }
});

function makeSendCtx(imagePath: string) {
  const registered: string[][] = [];
  const ctx = {
    host: {
      getClientForModel: () => undefined,
      imageContextService: {
        registerImagePaths: (_sid: string, paths: string[]) => {
          registered.push(paths);
        },
      },
      extractFilePathsFromText: () => [],
    },
    content: '看图',
    options: {
      model: 'model-a',
      sessionId: 's1',
      images: [{ path: imagePath }],
    },
    session: { id: 's1', messages: [{ role: 'user', content: '看图' }] },
    apiMessages: [],
    toolDefinitions: [],
  };
  return { ctx: ctx as never, registered };
}

function makeStreamPipeline(imagePath: string) {
  const registered: string[][] = [];
  const ctx = {
    apiMessages: [{ role: 'user', content: '看图' }],
    options: {
      model: 'model-a',
      sessionId: 's1',
      images: [{ path: imagePath }],
    },
    imageContextService: {
      registerImagePaths: (_sid: string, paths: string[]) => {
        registered.push(paths);
      },
    },
    extractFilePathsFromText: () => [],
    session: { id: 's1' },
    activeClient: {},
  };
  const pipeline = new StreamPipeline(ctx as never);
  return {
    pipeline,
    ctx: ctx as { apiMessages: Array<Record<string, unknown>> },
  };
}

describe('A-3 非流式 prepareApiMessages', () => {
  it('native：设置 multimodal 且不追加文本路径块', async () => {
    mockModel(true);
    const dir = await makeTempDir('liri-send-');
    const file = path.join(dir, 'tiny.png');
    await writeFile(file, TINY_PNG);
    const { ctx } = makeSendCtx(file);

    const apiMessages = await prepareApiMessages(ctx);
    expect(apiMessages[0].content).toBe('看图');
    const parts = apiMessages[0].multimodal as ContentPart[];
    expect(parts[0]).toEqual({ type: 'text', text: '看图' });
    expect(parts.length).toBe(2);
  });

  it('fallback：保持文本路径块且不设 multimodal', async () => {
    mockModel(false);
    const dir = await makeTempDir('liri-send-fb-');
    const file = path.join(dir, 'tiny.png');
    await writeFile(file, TINY_PNG);
    const { ctx } = makeSendCtx(file);

    const apiMessages = await prepareApiMessages(ctx);
    expect(typeof apiMessages[0].content).toBe('string');
    expect((apiMessages[0].content as string).includes(file)).toBe(true);
    expect('multimodal' in apiMessages[0]).toBe(false);
  });

  it('reject：>20MB 抛业务错误（可行动文案）', async () => {
    mockModel(true);
    const dir = await makeTempDir('liri-send-rj-');
    const file = path.join(dir, 'huge.png');
    await writeFile(file, '');
    await truncate(file, 20 * MB + 1);
    const { ctx } = makeSendCtx(file);

    await expect(prepareApiMessages(ctx)).rejects.toThrow(/20MB/);
  });
});

describe('A-3 流式 StreamPipeline.registerImages', () => {
  async function makeImageInImagesRoot(): Promise<string> {
    const imagesRoot = path.join(resolveOutputDir(), 'images');
    await mkdir(imagesRoot, { recursive: true });
    const dir = await mkdtemp(path.join(imagesRoot, 'liri-img-test-'));
    tempDirs.push(dir);
    const file = path.join(dir, 'tiny.png');
    await writeFile(file, TINY_PNG);
    return file;
  }

  it('native：设置 multimodal 且不追加文本路径块', async () => {
    mockModel(true);
    const file = await makeImageInImagesRoot();
    const { pipeline, ctx } = makeStreamPipeline(file);

    await pipeline.registerImages();
    expect(ctx.apiMessages[0].content).toBe('看图');
    const parts = ctx.apiMessages[0].multimodal as ContentPart[];
    expect(parts[0]).toEqual({ type: 'text', text: '看图' });
    expect(parts.length).toBe(2);
  });

  it('fallback：保持文本路径块且不设 multimodal', async () => {
    mockModel(false);
    const file = await makeImageInImagesRoot();
    const { pipeline, ctx } = makeStreamPipeline(file);

    await pipeline.registerImages();
    expect((ctx.apiMessages[0].content as string).includes(file)).toBe(true);
    expect('multimodal' in ctx.apiMessages[0]).toBe(false);
  });

  it('reject：>20MB 抛业务错误', async () => {
    mockModel(true);
    const imagesRoot = path.join(resolveOutputDir(), 'images');
    await mkdir(imagesRoot, { recursive: true });
    const dir = await mkdtemp(path.join(imagesRoot, 'liri-img-test-rj-'));
    tempDirs.push(dir);
    const file = path.join(dir, 'huge.png');
    await writeFile(file, '');
    await truncate(file, 20 * MB + 1);
    const { pipeline } = makeStreamPipeline(file);

    await expect(pipeline.registerImages()).rejects.toThrow(/20MB/);
  });
});

describe('A-3 压缩后 multimodal 仍在', () => {
  it('compact（Tier1/2）保留本轮 user 消息的 multimodal', async () => {
    const messages: ChatMessage[] = [];
    // 12 个工具轮 > keepHeadToolRounds(2) + keepTailToolRounds(8) ⇒ Tier2 裁剪生效
    for (let i = 0; i < 12; i++) {
      messages.push({
        role: 'assistant',
        content: '',
        tool_calls: [
          {
            id: `call_${i}`,
            type: 'function',
            function: { name: 'file_read', arguments: '{}' },
          },
        ],
      } as unknown as ChatMessage);
      messages.push({
        role: 'tool',
        content: 'x'.repeat(5000),
        tool_call_id: `call_${i}`,
      } as unknown as ChatMessage);
    }
    messages.push({
      role: 'user',
      content: '看图',
      multimodal: PARTS,
    } as unknown as ChatMessage);

    const outcome = await compactionOrchestrator.compact(
      messages,
      { model: 'test-model', sessionId: 's-compact-multimodal' },
      {
        skipTier3Sync: true,
        preEvaluated: {
          decision: 'trigger' as const,
          rawInputTokens: 200_000,
          uncalibratedTotal: 200_000,
          calibratedTotal: 200_000,
          estimateLowerBound: false,
          maxTokens: 128_000,
          ratio: 1.5,
        },
      }
    );

    expect(outcome.applied).toBe(true);
    const lastUser = [...outcome.messages]
      .reverse()
      .find((m) => m.role === 'user') as unknown as
      | { multimodal?: ContentPart[] }
      | undefined;
    expect(lastUser?.multimodal).toEqual(PARTS);
  });
});
