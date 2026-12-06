/**
 * 2026-12-06（真机 `session_mxaxhbevc6e723c708`）：生图 `n` 不足时自动补足。
 *
 * 现场：模型请求 `n:2`，Provider 只返回 1 张，工具仍报 success ⇒ 用户少拿到图。
 * 本文件钉住补足编排（次数/剩余张数/失败归因）与 Router 的缓存绕过。
 */
import { afterEach, describe, expect, it } from 'bun:test';

import {
  isImageAutoTopUpEnabled,
  topUpMissingImages,
  type TopUpImageItem,
} from '../../../packages/tool-media/src/tool-media/ImageGenerateTool/ImageGenerateTool';
import { ImageGenerationRouter } from '../../../packages/tool-media/src/tool-media/ImageGenerateTool/ImageGenerationRouter';
import type { ImageGenerationProvider } from '../../../packages/tool-media/src/tool-media/ImageGenerateTool/types';

function item(url: string): TopUpImageItem {
  return { url, provider: 'fake' };
}

describe('topUpMissingImages：按剩余张数补齐', () => {
  it('请求 3 张、已有 1 张 ⇒ 依次以 2、1 为 n 请求，最终 3 张', async () => {
    const asked: number[] = [];
    const result = await topUpMissingImages({
      requested: 3,
      already: 1,
      generate: async (n) => {
        asked.push(n);
        return { success: true, items: [item(`https://x/${n}.png`)] };
      },
    });

    expect(asked).toEqual([2, 1]);
    expect(result.attempts).toBe(2);
    expect(result.items).toHaveLength(2);
    expect(result.failure).toBeUndefined();
  });

  it('一次返回多张 ⇒ 用剩余数收敛，不超请求量', async () => {
    const asked: number[] = [];
    const result = await topUpMissingImages({
      requested: 4,
      already: 1,
      generate: async (n) => {
        asked.push(n);
        const count = n === 3 ? 2 : 1;
        return {
          success: true,
          items: Array.from({ length: count }, (_, i) =>
            item(`https://x/${n}-${i}.png`)
          ),
        };
      },
    });

    expect(asked).toEqual([3, 1]);
    expect(result.items).toHaveLength(3);
  });

  it('已满足请求量 ⇒ 不再请求', async () => {
    let calls = 0;
    const result = await topUpMissingImages({
      requested: 2,
      already: 2,
      generate: async () => {
        calls += 1;
        return { success: true, items: [item('https://x/a.png')] };
      },
    });

    expect(calls).toBe(0);
    expect(result.attempts).toBe(0);
  });

  it('补足请求失败 ⇒ 立即停止并带回真实原因（不谎报成功）', async () => {
    const result = await topUpMissingImages({
      requested: 2,
      already: 1,
      generate: async () => ({
        success: false,
        error: '余额不足',
        items: [],
      }),
    });

    expect(result.attempts).toBe(1);
    expect(result.items).toHaveLength(0);
    expect(result.failure).toContain('余额不足');
  });

  it('返回 0 张 / 抛异常 ⇒ 停止且归因可读', async () => {
    const empty = await topUpMissingImages({
      requested: 3,
      already: 1,
      generate: async () => ({ success: true, items: [] }),
    });
    expect(empty.failure).toContain('未返回可用图片');

    const thrown = await topUpMissingImages({
      requested: 3,
      already: 1,
      generate: async () => {
        throw new Error('连接超时');
      },
    });
    expect(thrown.failure).toContain('连接超时');
  });
});

describe('isImageAutoTopUpEnabled：自动补足开关（默认关闭）', () => {
  const original = process.env.IMAGE_GEN_AUTO_TOPUP;

  afterEach(() => {
    if (original === undefined) delete process.env.IMAGE_GEN_AUTO_TOPUP;
    else process.env.IMAGE_GEN_AUTO_TOPUP = original;
  });

  it('缺省 / false ⇒ 关闭；true ⇒ 开启', () => {
    delete process.env.IMAGE_GEN_AUTO_TOPUP;
    expect(isImageAutoTopUpEnabled()).toBe(false);

    process.env.IMAGE_GEN_AUTO_TOPUP = 'false';
    expect(isImageAutoTopUpEnabled()).toBe(false);

    process.env.IMAGE_GEN_AUTO_TOPUP = 'true';
    expect(isImageAutoTopUpEnabled()).toBe(true);
  });
});

describe('ImageGenerationRouter：补足必须跳过缓存', () => {
  function makeRouter(): {
    router: ImageGenerationRouter;
    urls: string[];
  } {
    const urls: string[] = [];
    const provider: ImageGenerationProvider = {
      name: 'fake-provider',
      type: 'openai',
      async generate() {
        const url = `https://example.com/${urls.length + 1}.png`;
        urls.push(url);
        return {
          success: true,
          data: [{ url }],
          model: 'fake-model',
          durationMs: 1,
        };
      },
      estimateCost() {
        return { estimatedUsd: 0.01, currency: 'USD', confidence: 'exact' };
      },
    };
    const router = new ImageGenerationRouter({
      cache: { enabled: true, ttlSeconds: 3600, semanticMatch: false },
    });
    router.setProviders([provider]);
    return { router, urls };
  }

  it('skipCache=true ⇒ 再调一次 Provider（缓存 key 不含 n，否则会拿到同一张图）', async () => {
    const { router, urls } = makeRouter();
    const params = {
      prompt: '一只猫',
      model: 'fake-model',
      size: '1024x1024',
    };

    const first = await router.generate({ ...params, n: 2 });
    const second = await router.generate(
      { ...params, n: 1 },
      { skipCache: true }
    );

    expect(first.result.data[0].url).toBe('https://example.com/1.png');
    expect(second.result.data[0].url).toBe('https://example.com/2.png');
    expect(urls).toHaveLength(2);
  });
});
