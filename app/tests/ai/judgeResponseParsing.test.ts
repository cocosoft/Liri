// MIT License
// Copyright (c) 2026 190615273@qq.com

/**
 * Issue #660：JudgeService 响应解析必须忽略后续其它 JSON 对象，
 * 并对 confidence 做 [0,1] 收敛、安全处理非字符串 tier。
 */
import { describe, expect, it } from 'bun:test';
import { JudgeService } from '../../src/ai/router/JudgeService.js';
import type { AIProvider } from '../../src/ai/providers/AIProvider.js';

async function classifyContent(content: string) {
  const provider = {
    id: 'judge-provider',
    displayName: 'Fake Judge',
    chat: async () => ({ content, model: 'judge-model' }),
  } as unknown as AIProvider;
  const judge = new JudgeService(
    null,
    { provider: 'judge-provider', model: 'judge-model', timeoutMs: 1000 },
    provider
  );
  return judge.classify('用户消息');
}

describe('JudgeService response parsing（Issue #660）', () => {
  it('多 JSON 对象响应取首个含 tier 的合法对象，不被示例中的 simple 误导', async () => {
    const result = await classifyContent(
      'The result is {"tier":"complex","confidence":0.9}. Example: {"note":"simple"}'
    );
    expect(result.tier).toBe('complex');
    expect(result.confidence).toBe(0.9);
  });

  it('confidence 收敛到 [0,1]，非法值使用默认 0.7', async () => {
    expect(
      (await classifyContent('{"tier":"medium","confidence":1.5}')).confidence
    ).toBe(1);
    expect(
      (await classifyContent('{"tier":"medium","confidence":-0.5}')).confidence
    ).toBe(0);
    expect(
      (await classifyContent('{"tier":"medium","confidence":"high"}'))
        .confidence
    ).toBe(0.7);
  });

  it('非字符串 tier 不抛错，安全归一为 medium', async () => {
    const result = await classifyContent('{"tier":123,"confidence":0.8}');
    expect(result.tier).toBe('medium');
    expect(result.confidence).toBe(0.8);
  });

  it('纯文本复杂描述仍按启发式返回 complex（#588 回归）', async () => {
    expect((await classifyContent('this task is complex')).tier).toBe(
      'complex'
    );
  });
});
