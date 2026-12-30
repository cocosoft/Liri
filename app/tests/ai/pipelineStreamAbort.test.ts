import { describe, expect, it } from 'bun:test';
import { AIPipeline } from '../../src/ai/middleware/Pipeline';
import type { AIProvider } from '../../src/ai/providers/AIProvider';

describe('#2738 AIPipeline.executeStream 提前 return 关闭内层 provider 生成器', () => {
  it('consumer return 级联关闭 provider generator finally', async () => {
    let closed = false;
    const provider = {
      id: 'test-provider',
      displayName: 'Test',
      chatStream: async function* () {
        try {
          yield 'a';
          yield 'b';
        } finally {
          closed = true;
        }
      },
    } as unknown as AIProvider;
    const pipeline = new AIPipeline();
    const stream = pipeline.executeStream(provider, [], { model: 'm' });
    const first = await stream.next();
    expect(first.value).toBe('a');
    await stream.return(undefined as never);
    expect(closed).toBe(true);
  });
});
