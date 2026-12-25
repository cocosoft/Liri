/**
 * 嵌入索引身份回归（P2-13）：知识库语义索引身份不得硬编码模型名。
 */
import { describe, it, expect } from 'bun:test';
import { EmbeddingManager } from '@modules/ai/embedding/EmbeddingManager';

describe('EmbeddingManager.getIdentity', () => {
  it('返回实际解析到的 provider 与模型名', async () => {
    const manager = new EmbeddingManager();
    await manager.initialize({ defaultProvider: 'local' });

    expect(manager.getIdentity()).toEqual({
      provider: 'local',
      model: 'nomic-embed-text',
    });
  });
});
