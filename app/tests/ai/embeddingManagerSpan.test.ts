// MIT License
// Copyright (c) 2026 190615273@qq.com

/**
 * EmbeddingManager 的 OTel 覆盖（P1-4，2026-12-09）
 *
 * 嵌入是唯一不经工具层（`chat.executeTool.*`）的非聊天 Provider 调用 ⇒
 * 必须由 `llm.embedding` span 覆盖，且成功/异常都结束 span，不泄漏 activeSpans。
 */
import { describe, expect, it } from 'bun:test';
import {
  EmbeddingBase,
  EmbeddingManager,
  type EmbeddingOptions,
  type EmbeddingResult,
} from '@modules/ai/embedding';
import { getOTelTracing } from '@openliri/infra/monitoring/otel/OTelTracing';

class FakeEmbeddingProvider extends EmbeddingBase {
  readonly modelName = 'fake-embed';
  readonly dimensions = 3;
  fail = false;

  async embed(
    texts: string[],
    _options?: EmbeddingOptions
  ): Promise<EmbeddingResult> {
    if (this.fail) throw new Error('embed failed');
    return {
      embeddings: texts.map(() => [0.1, 0.2, 0.3]),
      model: this.modelName,
      usage: { promptTokens: texts.length, totalTokens: texts.length },
    };
  }
}

async function makeManager(): Promise<{
  manager: EmbeddingManager;
  provider: FakeEmbeddingProvider;
}> {
  const manager = new EmbeddingManager();
  // defaultProvider=local 短路模型路由解析，测试不触碰 DB / 配置
  await manager.initialize({ defaultProvider: 'local' });
  const provider = new FakeEmbeddingProvider();
  manager.registerProvider('fake', provider);
  return { manager, provider };
}

describe('EmbeddingManager → OTel（P1-4）', () => {
  it('embed 成功：返回结果且 span 已结束', async () => {
    const { manager } = await makeManager();
    const before = getOTelTracing().getActiveSpans().size;

    const result = await manager.embed(['a', 'b'], { provider: 'fake' });

    expect(result.embeddings).toHaveLength(2);
    expect(getOTelTracing().getActiveSpans().size).toBe(before);
  });

  it('embedOne 成功：返回向量且 span 已结束', async () => {
    const { manager } = await makeManager();
    const before = getOTelTracing().getActiveSpans().size;

    const vector = await manager.embedOne('hello', { provider: 'fake' });

    expect(vector).toEqual([0.1, 0.2, 0.3]);
    expect(getOTelTracing().getActiveSpans().size).toBe(before);
  });

  it('embed 异常：原样重抛且 span 已结束', async () => {
    const { manager, provider } = await makeManager();
    provider.fail = true;
    const before = getOTelTracing().getActiveSpans().size;

    await expect(manager.embed(['a'], { provider: 'fake' })).rejects.toThrow(
      'embed failed'
    );

    expect(getOTelTracing().getActiveSpans().size).toBe(before);
  });
});
