/**
 * LLM 预算与超时回归（P1-16）
 */
import { describe, it, expect, beforeEach, afterEach } from 'bun:test';
import { existsSync, mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { KnowledgeLLMBudget } from '@openliri/knowledge/KnowledgeLLMBudget';
import { callKnowledgeLlm } from '@openliri/knowledge/llmCall';
import type { AIService } from '@openliri/infra/utils/aiContract';

let dir: string;

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), 'kb-llm-budget-'));
});

afterEach(() => {
  try {
    rmSync(dir, { recursive: true, force: true });
  } catch {
    // Windows：清理失败交给系统临时目录
  }
});

describe('KnowledgeLLMBudget 持久化与调用封装', () => {
  it('预算用量跨实例持久化，小时预算耗尽后拒绝调用', async () => {
    const statePath = join(dir, 'budget.json');
    const first = new KnowledgeLLMBudget(100, 5, statePath);
    first.consume(6, 'test');
    expect(existsSync(statePath)).toBe(true);

    const second = new KnowledgeLLMBudget(100, 5, statePath);
    expect(second.hasRemaining()).toBe(false);

    let called = 0;
    const ai = {
      generate: async () => {
        called++;
        return { content: 'x' };
      },
    } as unknown as AIService;

    await expect(
      callKnowledgeLlm(
        ai,
        [{ role: 'user' as never, content: 'hi', timestamp: 0 }],
        'm',
        {},
        'test',
        second
      )
    ).rejects.toThrow('预算');
    expect(called).toBe(0);
  });

  it('调用透传 AbortSignal 并按 usage 消费预算', async () => {
    const statePath = join(dir, 'budget2.json');
    const budget = new KnowledgeLLMBudget(100, 100, statePath);
    let capturedOptions: Record<string, unknown> | undefined;
    const ai = {
      generate: async (
        _messages: unknown,
        _model: unknown,
        options?: Record<string, unknown>
      ) => {
        capturedOptions = options;
        return {
          content: 'ok',
          usage: { prompt_tokens: 1, completion_tokens: 1, total_tokens: 2 },
        };
      },
    } as unknown as AIService;

    const response = await callKnowledgeLlm(
      ai,
      [{ role: 'user' as never, content: 'hi', timestamp: 0 }],
      'm',
      { max_tokens: 10 },
      'test',
      budget
    );

    expect(response.content).toBe('ok');
    expect(capturedOptions?.signal).toBeInstanceOf(AbortSignal);
    expect(budget.dailyUsed).toBe(2);
    expect(new KnowledgeLLMBudget(100, 100, statePath).dailyUsed).toBe(2);
  });
});
