/**
 * callKnowledgeLlm 字符串 token usage 数值归一回归（issue #2261）。
 */
import { describe, expect, it } from 'bun:test';
import { callKnowledgeLlm } from '@openliri/knowledge/llmCall';

describe('callKnowledgeLlm token usage（issue #2261）', () => {
  it('字符串 prompt/completion tokens 按数值求和而非字符串拼接', async () => {
    const consumed: unknown[] = [];
    const budget = {
      hasRemaining: () => true,
      consume: (tokens: unknown) => {
        consumed.push(tokens);
      },
    };
    const ai = {
      generate: async () => ({
        content: 'ok',
        usage: { prompt_tokens: '5', completion_tokens: '3' },
      }),
    } as never;
    await callKnowledgeLlm(
      ai,
      [{ role: 'user' as never, content: 'hi' }],
      'test-model',
      {},
      'test-source',
      budget as never
    );
    expect(consumed).toEqual([8]);
    expect(typeof consumed[0]).toBe('number');

    consumed.length = 0;
    await callKnowledgeLlm(
      ai,
      [{ role: 'user' as never, content: 'hi' }],
      'test-model',
      {},
      'test-source',
      budget as never
    );
    expect(consumed[0]).toBe(8);
  });
});
