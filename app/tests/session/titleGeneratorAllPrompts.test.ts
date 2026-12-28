import { describe, expect, test } from 'bun:test';
import { TitleGenerator } from '../../../packages/agent/src/agent/TitleGenerator';

describe('TitleGenerator all-prompts 素材上限（Issue #1725）', () => {
  test('超过 500 字符的用户汇总素材不会被截断到 500', async () => {
    const generator = new TitleGenerator();
    const longPrompt = 'P'.repeat(1200);
    let capturedUserContent = '';
    const title = await generator.generateTitle(
      longPrompt,
      'assistant reply',
      async (messages) => {
        capturedUserContent = messages[1]?.content ?? '';
        return '长会话标题';
      }
    );
    expect(title).toBe('长会话标题');
    expect(capturedUserContent).toContain(longPrompt);
  });
});
