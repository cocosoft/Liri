// MIT License
// Copyright (c) 2026 190615273@qq.com

/**
 * T-11 Phase B1（2026-12-18）：工具结果图片直连 —— 能力门 / 预算 / 回落 / 落盘
 *
 * 锁定：
 * - 能力门读 DB `capabilities.vision`（含 UUID 别名），支持 anthropic / openai 协议；
 * - 支持 ⇒ anthropic 写入 tool 消息 multimodal；openai 在工具批次后追加带图 user 消息；
 * - 预算按最新优先：超限时省略较旧图片并追加模型可见占位；
 * - 不支持/文件缺失/越权路径 ⇒ 剥离图片引用、保持文本（document_render 自带提示时逐字节一致）；
 * - `createToolResultMessage` 只落引用元数据，不把路径/base64 塞进 TOOL_RESULT.value。
 */

import {
  afterEach,
  beforeAll,
  afterAll,
  describe,
  expect,
  it,
  spyOn,
} from 'bun:test';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import type {
  ChatMessage,
  ImageContentPart,
} from '../../src/ai/models/types.js';
import {
  prepareToolResultImagesForRequest,
  resolveToolResultImageSupport,
} from '../../src/ai/toolResultImages.js';
import { ModelPricingService } from '../../src/ai/models/ModelPricingService.js';
import { MessageServiceImpl } from '../../src/chat/services/MessageService.js';
import { KNOWN_SESSION_EVENT_TYPES } from '@modules/session/types/knownEventTypes';

// 1x1 透明 PNG（合法魔数 + 最小载荷）
const TINY_PNG = Buffer.from(
  'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAusB9Wl2nH0AAAAASUVORK5CYII=',
  'base64'
);

let dir = '';
let imgPath = '';

const spies: Array<{ mockRestore: () => void }> = [];

function mockModel(opts: {
  capabilities?: string[] | null;
  throwError?: boolean;
  aliasTo?: string;
}): void {
  spies.push(
    spyOn(ModelPricingService.prototype, 'initialize').mockResolvedValue(
      undefined
    )
  );
  if (opts.aliasTo) {
    spies.push(
      spyOn(ModelPricingService.prototype, 'getPricingById').mockResolvedValue({
        modelId: opts.aliasTo,
      } as never)
    );
  }
  spies.push(
    spyOn(ModelPricingService.prototype, 'getPricing').mockImplementation(
      (async () => {
        if (opts.throwError) throw new Error('db down');
        if (opts.capabilities === null || opts.capabilities === undefined) {
          return undefined;
        }
        return { capabilities: opts.capabilities } as never;
      }) as never
    )
  );
}

beforeAll(() => {
  dir = mkdtempSync(join(tmpdir(), 'tool-result-images-'));
  imgPath = join(dir, 'page.png');
  writeFileSync(imgPath, TINY_PNG);
});

afterAll(() => {
  rmSync(dir, { recursive: true, force: true });
});

afterEach(() => {
  while (spies.length > 0) spies.pop()!.mockRestore();
});

describe('resolveToolResultImageSupport', () => {
  it('未接通协议的协议 ⇒ 不支持（protocol_unsupported）', async () => {
    mockModel({ capabilities: ['vision'] });
    const res = await resolveToolResultImageSupport('vision-model', 'gemini');
    expect(res.supported).toBe(false);
    expect(res.reason).toBe('protocol_unsupported');
  });

  it('声明 vision + openai（OpenAI 兼容协议）⇒ 支持', async () => {
    mockModel({ capabilities: ['vision'] });
    const res = await resolveToolResultImageSupport('vision-model', 'openai');
    expect(res).toEqual({
      supported: true,
      resolvedModel: 'vision-model',
    });
  });

  it('模型未声明 vision ⇒ 不支持（vision_not_declared）', async () => {
    mockModel({ capabilities: ['streaming'] });
    const res = await resolveToolResultImageSupport(
      'text-only-model',
      'anthropic'
    );
    expect(res.supported).toBe(false);
    expect(res.reason).toBe('vision_not_declared');
  });

  it('模型未登记 / 读库失败 / 模型缺失 ⇒ 不支持（fail-closed）', async () => {
    mockModel({ capabilities: null });
    expect(
      (await resolveToolResultImageSupport('unknown-model', 'anthropic')).reason
    ).toBe('model_not_registered');
    mockModel({ throwError: true });
    expect(
      (await resolveToolResultImageSupport('any-model', 'anthropic')).reason
    ).toBe('capability_lookup_failed');
    expect(
      (await resolveToolResultImageSupport(undefined, 'anthropic')).reason
    ).toBe('model_unresolved');
  });

  it('声明 vision + anthropic ⇒ 支持；UUID 别名解析到同一模型', async () => {
    mockModel({ capabilities: ['vision', 'streaming'] });
    const direct = await resolveToolResultImageSupport(
      'vision-model',
      'anthropic'
    );
    expect(direct).toEqual({
      supported: true,
      resolvedModel: 'vision-model',
    });

    mockModel({ capabilities: ['vision'], aliasTo: 'vision-model' });
    const uuid = '123e4567-e89b-12d3-a456-426614174000';
    const alias = await resolveToolResultImageSupport(uuid, 'anthropic');
    expect(alias).toEqual({
      supported: true,
      resolvedModel: 'vision-model',
    });
  });
});

describe('prepareToolResultImagesForRequest', () => {
  const toolMessage = (
    content: string,
    images: ChatMessage['toolResultImages']
  ) =>
    ({
      role: 'tool',
      content,
      tool_call_id: 'tc-1',
      toolResultImages: images,
    }) as ChatMessage;

  it('无图片引用的消息原样返回（同一引用，零改写）', async () => {
    const messages: ChatMessage[] = [
      { role: 'user', content: '你好' },
      { role: 'tool', content: '结果', tool_call_id: 'tc-1' },
    ];
    const out = await prepareToolResultImagesForRequest(
      messages,
      'vision-model',
      { protocol: 'anthropic', allowedRoots: [dir] }
    );
    expect(out).toBe(messages);
  });

  it('支持路由：引用转 text + image 块，移除 toolResultImages', async () => {
    mockModel({ capabilities: ['vision'] });
    const messages = [
      { role: 'user', content: '看图' } as ChatMessage,
      toolMessage('渲染结果\nimage_analysis 提示', [
        { path: imgPath, mimeType: 'image/png' },
      ]),
    ];
    const out = await prepareToolResultImagesForRequest(
      messages,
      'vision-model',
      { protocol: 'anthropic', allowedRoots: [dir] }
    );
    expect(out[0]).toBe(messages[0]);
    const tool = out[1]!;
    expect(tool.toolResultImages).toBeUndefined();
    expect(tool.multimodal).toHaveLength(2);
    expect(tool.multimodal![0]).toEqual({
      type: 'text',
      text: '渲染结果\nimage_analysis 提示',
    });
    const imagePart = tool.multimodal![1] as ImageContentPart;
    expect(imagePart.type).toBe('image_url');
    expect(imagePart.image_url.url).toBe(
      `data:image/png;base64,${TINY_PNG.toString('base64')}`
    );
  });

  it('不支持路由：剥离图片且文本逐字节不变（document_render 自带提示）', async () => {
    mockModel({ capabilities: [] });
    const original = toolMessage(
      '已渲染 1 页\n可用 image_analysis(inputPath=...)',
      [{ path: imgPath, mimeType: 'image/png' }]
    );
    const out = await prepareToolResultImagesForRequest(
      [original],
      'text-only-model',
      { protocol: 'anthropic', allowedRoots: [dir] }
    );
    expect(out[0]!.toolResultImages).toBeUndefined();
    expect(out[0]!.multimodal).toBeUndefined();
    expect(JSON.stringify(out[0])).toBe(
      JSON.stringify({
        role: 'tool',
        content: '已渲染 1 页\n可用 image_analysis(inputPath=...)',
        tool_call_id: 'tc-1',
      })
    );
  });

  it('不支持路由且文本无提示 ⇒ 追加可照抄的 image_analysis 提示', async () => {
    mockModel({ capabilities: [] });
    const out = await prepareToolResultImagesForRequest(
      [toolMessage('纯文本结果', [{ path: imgPath }])],
      'text-only-model',
      { protocol: 'openai', allowedRoots: [dir] }
    );
    expect(out[0]!.toolResultImages).toBeUndefined();
    expect(out[0]!.content).toContain('image_analysis(inputPath=');
    // 路径按 JSON 字符串转义（与 Phase A nextCallHint 同口径，可照抄）
    expect(out[0]!.content).toContain(JSON.stringify(imgPath));
  });

  it('路径越权 / 文件缺失 ⇒ 跳过该图并回落文本（不阻断请求）', async () => {
    mockModel({ capabilities: ['vision'] });
    const outside = join(tmpdir(), 'not-managed.png');
    const out = await prepareToolResultImagesForRequest(
      [
        toolMessage('A', [{ path: outside }]),
        toolMessage('B', [{ path: join(dir, 'missing.png') }]),
      ],
      'vision-model',
      { protocol: 'anthropic', allowedRoots: [dir] }
    );
    for (const msg of out) {
      expect(msg.multimodal).toBeUndefined();
      expect(msg.toolResultImages).toBeUndefined();
    }
  });

  it('数量上限：单次请求最多 4 张（跨消息累计）', async () => {
    mockModel({ capabilities: ['vision'] });
    const refs = Array.from({ length: 5 }, () => ({ path: imgPath }));
    const out = await prepareToolResultImagesForRequest(
      [toolMessage('多页', refs)],
      'vision-model',
      { protocol: 'anthropic', allowedRoots: [dir] }
    );
    expect(out[0]!.multimodal).toHaveLength(5); // 1 text + 4 images
  });

  it('总字节上限：超 8MB 的后续图片被丢弃（fail-closed）并追加占位', async () => {
    mockModel({ capabilities: ['vision'] });
    const bigPath = join(dir, 'big.png');
    writeFileSync(bigPath, Buffer.concat([TINY_PNG, Buffer.alloc(4_600_000)]));
    const out = await prepareToolResultImagesForRequest(
      [toolMessage('大图', [{ path: bigPath }, { path: bigPath }])],
      'vision-model',
      { protocol: 'anthropic', allowedRoots: [dir] }
    );
    expect(out[0]!.multimodal).toHaveLength(2); // 1 text + 1 image
    expect(out[0]!.content).toContain('图片未随请求发送');
    expect(out[0]!.content).toContain('image_analysis(inputPath=');
  });

  it('数量上限：按最新优先保留，较旧图片被省略并追加模型可见占位', async () => {
    mockModel({ capabilities: ['vision'] });
    const paths = Array.from({ length: 5 }, (_, i) => {
      const p = join(dir, `newest-${i}.png`);
      writeFileSync(p, TINY_PNG);
      return p;
    });
    const messages = paths.map((p, i) =>
      toolMessage(`第 ${i + 1} 张`, [{ path: p }])
    );
    const out = await prepareToolResultImagesForRequest(
      messages,
      'vision-model',
      { protocol: 'anthropic', allowedRoots: [dir] }
    );

    // 第 1 张最旧被省略：无图片块，但有可照抄占位（含原路径）
    expect(out[0]!.multimodal).toBeUndefined();
    expect(out[0]!.content).toContain('图片未随请求发送');
    expect(out[0]!.content).toContain(paths[0]!);
    expect(out[0]!.content).toContain('image_analysis(inputPath=');
    // 第 2~5 张（最新 4 张）全部保留
    for (let i = 1; i < out.length; i += 1) {
      expect(out[i]!.multimodal).toHaveLength(2);
    }
  });

  it('超大工具图片按像素预算降采样，并在文本中给出坐标换算提示', async () => {
    mockModel({ capabilities: ['vision'] });
    const { default: sharp } = await import('sharp');
    const bigPath = join(dir, 'wide.png');
    writeFileSync(
      bigPath,
      await sharp({
        create: {
          width: 3000,
          height: 1000,
          channels: 3,
          background: { r: 255, g: 255, b: 255 },
        },
      })
        .png()
        .toBuffer()
    );

    const out = await prepareToolResultImagesForRequest(
      [toolMessage('大图结果', [{ path: bigPath, mimeType: 'image/png' }])],
      'vision-model',
      { protocol: 'anthropic', allowedRoots: [dir] }
    );

    expect(out[0]!.content).toContain('已缩小至');
    expect(out[0]!.content).toContain('原图 3000x1000');
    const imagePart = out[0]!.multimodal!.find(
      (p) => p.type === 'image_url'
    ) as ImageContentPart;
    expect(imagePart.image_url.url.startsWith('data:image/jpeg;base64,')).toBe(
      true
    );
  });

  it('图片被省略时回调 onImageOffload（供会话层落 context/image-offload 事件）', async () => {
    mockModel({ capabilities: ['vision'] });
    const notices: Array<{
      protocol: string;
      attached: number;
      omitted: Array<{ path: string; reason: string }>;
    }> = [];
    await prepareToolResultImagesForRequest(
      [
        toolMessage(
          '5 张',
          Array.from({ length: 5 }, () => ({ path: imgPath }))
        ),
      ],
      'vision-model',
      {
        protocol: 'openai',
        allowedRoots: [dir],
        onImageOffload: (notice) => notices.push(notice),
      }
    );

    expect(notices).toHaveLength(1);
    expect(notices[0]!.protocol).toBe('openai');
    expect(notices[0]!.attached).toBe(4);
    expect(notices[0]!.omitted).toHaveLength(1);
    expect(notices[0]!.omitted[0]).toMatchObject({
      path: imgPath,
      reason: 'image_count_limit',
    });
  });

  it('context/image-offload 已登记进已知会话事件清单', () => {
    expect(KNOWN_SESSION_EVENT_TYPES.has('context/image-offload')).toBe(true);
  });

  it('openai 兼容协议：tool 消息保持纯文本，工具批次后追加带图 user 消息', async () => {
    mockModel({ capabilities: ['vision'] });
    const messages = [
      { role: 'user', content: '看页面' } as ChatMessage,
      toolMessage('渲染结果', [{ path: imgPath, mimeType: 'image/png' }]),
      {
        role: 'tool',
        content: '第二个工具结果',
        tool_call_id: 'tc-2',
      } as ChatMessage,
      { role: 'assistant', content: '继续' } as ChatMessage,
    ];
    const out = await prepareToolResultImagesForRequest(
      messages,
      'vision-model',
      { protocol: 'openai', allowedRoots: [dir] }
    );

    const toolMsg = out.find((m) => m.role === 'tool')!;
    expect(toolMsg.toolResultImages).toBeUndefined();
    expect(toolMsg.multimodal).toBeUndefined();
    expect(typeof toolMsg.content).toBe('string');

    const followUp = out.find(
      (m) => m.role === 'user' && (m.multimodal?.length ?? 0) > 0
    )!;
    expect(followUp).toBeDefined();
    // 追加位置：整个工具批次之后、后续 assistant 之前
    const followIdx = out.indexOf(followUp);
    const toolIdxs = out
      .map((m, i) => (m.role === 'tool' ? i : -1))
      .filter((i) => i >= 0);
    expect(followIdx).toBeGreaterThan(Math.max(...toolIdxs));
    expect(followUp.content).toContain('以下是工具结果附带的图片');
    const parts = followUp.multimodal!;
    const imagePart = parts.find(
      (p) => p.type === 'image_url'
    ) as ImageContentPart;
    expect(imagePart.image_url.url).toBe(
      `data:image/png;base64,${TINY_PNG.toString('base64')}`
    );
    expect(
      parts.some((p) => p.type === 'text' && p.text.includes(imgPath))
    ).toBe(true);
  });
});

describe('createToolResultMessage 图片引用落盘', () => {
  const svc = new MessageServiceImpl();

  it('图片引用写入 metadata.toolResultImages，TOOL_RESULT.value 不含路径/base64', () => {
    const msg = svc.createToolResultMessage(
      {
        toolCallId: 'tc-1',
        toolName: 'document_render',
        result: { success: true },
        images: [{ path: imgPath, mimeType: 'image/png' }],
      },
      { sessionId: 's-1' }
    );
    expect(msg.metadata?.toolResultImages).toEqual([
      { path: imgPath, mimeType: 'image/png' },
    ]);
    const block = msg.content[0] as { value: string };
    expect(block.value).not.toContain(imgPath);
    expect(block.value).not.toContain(TINY_PNG.toString('base64'));
  });

  it('无图片 ⇒ 不落空数组键（保持原 metadata 形状）', () => {
    const msg = svc.createToolResultMessage(
      { toolCallId: 'tc-2', toolName: 'grep', result: 'ok' },
      { sessionId: 's-1' }
    );
    expect('toolResultImages' in (msg.metadata ?? {})).toBe(false);
  });
});
