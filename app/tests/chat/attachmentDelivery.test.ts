// MIT License
// Copyright (c) 2026 190615273@qq.com

/**
 * 图片投递策略与构包 helper 单测（A-1 / A-2）
 *
 * 锁定：决策表全分支、text part 必存在、>2MB 缩放后 mime=image/jpeg、
 * 极端压缩仍超 20MB ⇒ reject、全部无效 ⇒ fallback。
 */

import { afterEach, describe, expect, it, spyOn } from 'bun:test';
import { mkdtemp, rm, truncate, writeFile } from 'node:fs/promises';
import { randomBytes } from 'node:crypto';
import { tmpdir } from 'node:os';
import path from 'node:path';
import {
  decideImageDelivery,
  protocolSupportsImages,
  SHRINK_TARGET_BYTES,
} from '../../src/chat/services/imageDeliveryPolicy';
import { buildImageMultimodalParts } from '../../src/chat/services/imageMultimodalParts';
import { ModelPricingService, providerRegistry } from '@modules/ai';
import { ImageInputRouter } from '@openliri/tool-media';
import { imageToContentPart } from '../../src/ai/models/types';

const MB = 1024 * 1024;

const TINY_PNG = Buffer.from(
  'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+/p9sAAAAASUVORK5CYII=',
  'base64'
);
const TINY_GIF = Buffer.from(
  'R0lGODlhAQABAIAAAAAAAP///ywAAAAAAQABAAACAUwAOw==',
  'base64'
);

describe('decideImageDelivery 决策表', () => {
  const base = {
    sizeBytes: 1024,
    mime: 'image/png',
    visionCapable: true as boolean | undefined,
    protocolSupportsImages: true,
  };

  it('能力位不可靠（undefined/false）⇒ tool-bridge', () => {
    expect(decideImageDelivery({ ...base, visionCapable: undefined })).toBe(
      'tool-bridge'
    );
    expect(decideImageDelivery({ ...base, visionCapable: false })).toBe(
      'tool-bridge'
    );
  });

  it('协议不支持 ⇒ tool-bridge', () => {
    expect(
      decideImageDelivery({ ...base, protocolSupportsImages: false })
    ).toBe('tool-bridge');
  });

  it('超过 20MB ⇒ reject（即使 MIME 不在白名单）', () => {
    expect(
      decideImageDelivery({
        ...base,
        sizeBytes: 20 * MB + 1,
        mime: 'image/gif',
      })
    ).toBe('reject');
  });

  it('恰好 20MB 且 MIME 在白名单 ⇒ web-native（边界）', () => {
    expect(decideImageDelivery({ ...base, sizeBytes: 20 * MB })).toBe(
      'web-native'
    );
  });

  it('MIME 不在白名单 ⇒ tool-bridge', () => {
    expect(decideImageDelivery({ ...base, mime: 'image/gif' })).toBe(
      'tool-bridge'
    );
  });

  it('png / jpeg / webp ⇒ web-native', () => {
    for (const mime of ['image/png', 'image/jpeg', 'image/webp']) {
      expect(decideImageDelivery({ ...base, mime })).toBe('web-native');
    }
  });
});

describe('protocolSupportsImages 白名单', () => {
  it('OpenAI 兼容 / Anthropic / Gemini ⇒ true', () => {
    for (const type of [
      'openai',
      'deepseek',
      'azure',
      'anthropic',
      'google',
      'vertex',
      'firstParty',
    ]) {
      expect(protocolSupportsImages(type)).toBe(true);
    }
  });

  it('ollama / bedrock / 媒体供应商 / undefined ⇒ false', () => {
    expect(protocolSupportsImages('ollama')).toBe(false);
    expect(protocolSupportsImages('bedrock')).toBe(false);
    expect(protocolSupportsImages('fal')).toBe(false);
    expect(protocolSupportsImages(undefined)).toBe(false);
    expect(protocolSupportsImages('')).toBe(false);
  });
});

describe('imageToContentPart 可选 mime', () => {
  it('缺省仍为 image/png（既有语义不变）', () => {
    const part = imageToContentPart(Buffer.from([1, 2, 3]));
    expect(part.image_url.url.startsWith('data:image/png;base64,')).toBe(true);
  });

  it('显式 mime ⇒ data URL 使用该 mime', () => {
    const part = imageToContentPart(
      Buffer.from([1, 2, 3]),
      undefined,
      'image/jpeg'
    );
    expect(part.image_url.url.startsWith('data:image/jpeg;base64,')).toBe(true);
  });
});

describe('buildImageMultimodalParts helper', () => {
  let dir: string | null = null;
  let pricingSpy: ReturnType<typeof spyOn> | null = null;
  let providerSpy: ReturnType<typeof spyOn> | null = null;
  let shrinkSpy: ReturnType<typeof spyOn> | null = null;

  async function makeDir(): Promise<string> {
    dir = await mkdtemp(path.join(tmpdir(), 'liri-image-delivery-'));
    return dir;
  }

  function mockModel(opts: {
    vision: boolean | undefined;
    providerType: string | undefined;
  }): void {
    // modelPricingService 是 Proxy 门面，按原型方法拦截才能命中实例调用
    pricingSpy = spyOn(
      ModelPricingService.prototype,
      'getPricing'
    ).mockResolvedValue(
      opts.vision === undefined
        ? undefined
        : ({ capabilities: opts.vision ? ['vision'] : [] } as never)
    );
    providerSpy = spyOn(
      providerRegistry,
      'resolveModelToProviderId'
    ).mockReturnValue(opts.providerType);
  }

  afterEach(async () => {
    pricingSpy?.mockRestore();
    pricingSpy = null;
    providerSpy?.mockRestore();
    providerSpy = null;
    shrinkSpy?.mockRestore();
    shrinkSpy = null;
    if (dir) {
      await rm(dir, { recursive: true, force: true });
      dir = null;
    }
  });

  it('text part 必存在且用户原话原样保留（native）', async () => {
    const root = await makeDir();
    const file = path.join(root, 'tiny.png');
    await writeFile(file, TINY_PNG);
    mockModel({ vision: true, providerType: 'openai' });

    const res = await buildImageMultimodalParts([file], 'model-a', '用户原话');
    expect(res.kind).toBe('native');
    if (res.kind !== 'native') return;
    expect(res.parts[0]).toEqual({ type: 'text', text: '用户原话' });
    expect(res.parts.length).toBe(2);
    const img = res.parts[1] as { type: string; image_url: { url: string } };
    expect(img.type).toBe('image_url');
    expect(img.image_url.url.startsWith('data:image/png;base64,')).toBe(true);
    expect(res.imageCount).toBe(1);
    expect(res.shrunkCount).toBe(0);
    expect(res.totalBytes).toBe(TINY_PNG.length);
  });

  it('全部无效（不存在）⇒ fallback', async () => {
    const root = await makeDir();
    mockModel({ vision: true, providerType: 'openai' });
    const res = await buildImageMultimodalParts(
      [path.join(root, 'missing.png')],
      'model-a',
      'hi'
    );
    expect(res.kind).toBe('fallback');
  });

  it('能力位缺失 ⇒ fallback', async () => {
    const root = await makeDir();
    const file = path.join(root, 'tiny.png');
    await writeFile(file, TINY_PNG);
    mockModel({ vision: undefined, providerType: 'openai' });
    const res = await buildImageMultimodalParts([file], 'model-a', 'hi');
    expect(res.kind).toBe('fallback');
  });

  it('协议不支持（ollama）⇒ fallback', async () => {
    const root = await makeDir();
    const file = path.join(root, 'tiny.png');
    await writeFile(file, TINY_PNG);
    mockModel({ vision: true, providerType: 'ollama' });
    const res = await buildImageMultimodalParts([file], 'model-a', 'hi');
    expect(res.kind).toBe('fallback');
  });

  it('gif（MIME 不在白名单）⇒ fallback', async () => {
    const root = await makeDir();
    const file = path.join(root, 'tiny.gif');
    await writeFile(file, TINY_GIF);
    mockModel({ vision: true, providerType: 'openai' });
    const res = await buildImageMultimodalParts([file], 'model-a', 'hi');
    expect(res.kind).toBe('fallback');
  });

  it('超过 20MB ⇒ reject（不读取大文件）', async () => {
    const root = await makeDir();
    const file = path.join(root, 'huge.png');
    await writeFile(file, '');
    await truncate(file, 20 * MB + 1);
    mockModel({ vision: true, providerType: 'openai' });
    const res = await buildImageMultimodalParts([file], 'model-a', 'hi');
    expect(res.kind).toBe('reject');
  });

  it('>2MB 缩放后 mime 改为 image/jpeg', async () => {
    const root = await makeDir();
    const file = path.join(root, 'large.png');
    const { default: sharp } = await import('sharp');
    const width = 1200;
    const height = 1200;
    const raw = randomBytes(width * height * 3);
    const png = await sharp(raw, { raw: { width, height, channels: 3 } })
      .png()
      .toBuffer();
    expect(png.length).toBeGreaterThan(SHRINK_TARGET_BYTES);
    expect(png.length).toBeLessThan(20 * MB);
    await writeFile(file, png);
    mockModel({ vision: true, providerType: 'openai' });

    const res = await buildImageMultimodalParts([file], 'model-a', '看图');
    expect(res.kind).toBe('native');
    if (res.kind !== 'native') return;
    expect(res.shrunkCount).toBe(1);
    const img = res.parts[1] as { image_url: { url: string } };
    expect(img.image_url.url.startsWith('data:image/jpeg;base64,')).toBe(true);
  });

  it('极端压缩后仍超 20MB ⇒ reject', async () => {
    const root = await makeDir();
    const file = path.join(root, 'edge.png');
    const buf = Buffer.alloc(3 * MB);
    TINY_PNG.copy(buf, 0, 0, 8);
    await writeFile(file, buf);
    mockModel({ vision: true, providerType: 'openai' });
    shrinkSpy = spyOn(
      ImageInputRouter.prototype,
      'shrinkIfNeeded'
    ).mockResolvedValue({
      buffer: Buffer.alloc(21 * MB),
      shrunk: true,
    });

    const res = await buildImageMultimodalParts([file], 'model-a', '看图');
    expect(res.kind).toBe('reject');
  });
});
