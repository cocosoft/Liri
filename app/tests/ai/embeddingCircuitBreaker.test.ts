import { describe, expect, it } from 'bun:test';
import {
  EmbeddingBase,
  EmbeddingManager,
  type EmbeddingOptions,
  type EmbeddingResult,
} from '@modules/ai/embedding';

class FlakyEmbeddingProvider extends EmbeddingBase {
  readonly modelName = 'flaky-embed';
  readonly dimensions = 2;
  calls = 0;
  fail = true;

  async embed(
    texts: string[],
    _options?: EmbeddingOptions
  ): Promise<EmbeddingResult> {
    this.calls += 1;
    if (this.fail) {
      const err = new Error('connect ECONNREFUSED 127.0.0.1:11434');
      (err as NodeJS.ErrnoException).code = 'ECONNREFUSED';
      throw err;
    }
    return {
      embeddings: texts.map(() => [0.1, 0.2]),
      model: this.modelName,
      usage: { promptTokens: texts.length, totalTokens: texts.length },
    };
  }
}

describe('Phase 35：Embedding 失败熔断', () => {
  it('连接拒绝后打开熔断，冷却内不再调用 provider，冷却后半开恢复', async () => {
    let now = 1_000;
    const manager = new EmbeddingManager({
      now: () => now,
      failureThreshold: 2,
      baseCooldownMs: 1_000,
      maxCooldownMs: 4_000,
    });
    await manager.initialize({ defaultProvider: 'local' });
    const provider = new FlakyEmbeddingProvider();
    manager.registerProvider('flaky', provider);

    await expect(
      manager.embedOne('a', { provider: 'flaky' })
    ).rejects.toThrow('ECONNREFUSED');
    expect(provider.calls).toBe(1);
    expect(manager.getCircuitStatus('flaky').state).toBe('open');

    await expect(
      manager.embed(['b'], { provider: 'flaky' })
    ).rejects.toMatchObject({ code: 'EMBEDDING_CIRCUIT_OPEN' });
    expect(provider.calls).toBe(1);

    now += 1_001;
    provider.fail = false;
    const vector = await manager.embedOne('c', { provider: 'flaky' });
    expect(vector).toEqual([0.1, 0.2]);
    expect(provider.calls).toBe(2);
    expect(manager.getCircuitStatus('flaky').state).toBe('closed');
  });

  it('普通失败达到阈值才打开熔断', async () => {
    let now = 1_000;
    const manager = new EmbeddingManager({
      now: () => now,
      failureThreshold: 2,
      baseCooldownMs: 1_000,
      maxCooldownMs: 4_000,
    });
    await manager.initialize({ defaultProvider: 'local' });
    const provider = new FlakyEmbeddingProvider();
    provider.fail = true;
    const original = provider.embed.bind(provider);
    provider.embed = async (texts, options) => {
      provider.calls += 1;
      if (provider.fail) throw new Error('embed service error');
      return original(texts, options);
    };
    manager.registerProvider('generic', provider);

    await expect(
      manager.embedOne('a', { provider: 'generic' })
    ).rejects.toThrow('embed service error');
    expect(manager.getCircuitStatus('generic').state).toBe('closed');
    await expect(
      manager.embedOne('b', { provider: 'generic' })
    ).rejects.toThrow('embed service error');
    expect(manager.getCircuitStatus('generic').state).toBe('open');
    await expect(
      manager.embedOne('c', { provider: 'generic' })
    ).rejects.toMatchObject({ code: 'EMBEDDING_CIRCUIT_OPEN' });
    expect(provider.calls).toBe(2);
  });
});
