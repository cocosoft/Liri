import { describe, expect, it } from 'bun:test';
import { buildContextBudgetGuidance } from '../../src/chat/services/context/contextBudgetGuidance';
import { setModelWindow } from '@openliri/infra/utils/ContextWindowResolver';

describe('上下文窗口与预算模型可见指导（Codex context_window_guidance 对齐）', () => {
  it('展示窗口来源、上次请求占比、累计用量与压缩次数', () => {
    setModelWindow('budget-test-model', 128_000);
    const guidance = buildContextBudgetGuidance({
      metadata: {
        model: 'budget-test-model',
        tokenUsage: {
          inputTokens: 1000,
          outputTokens: 200,
          cacheReadTokens: 50,
          cacheCreationTokens: 10,
          lastPromptTokens: 64_000,
        },
        trajectoryCompactions: [{ startSeq: 1, endSeq: 2 }],
      },
    } as never);
    expect(guidance).not.toBeNull();
    expect(guidance?.contextWindowTokens).toBe(128_000);
    expect(guidance?.windowSource).toBe('db');
    expect(guidance?.lastPromptTokens).toBe(64_000);
    expect(guidance?.usedRatio).toBeCloseTo(0.5);
    expect(guidance?.compactionCount).toBe(1);
    expect(guidance?.text).toContain('128000 tokens');
    expect(guidance?.text).toContain('约占窗口 50.0%');
    expect(guidance?.text).toContain('已发生上下文压缩：1 次');
    expect(guidance?.text).toContain('输入 1000 / 输出 200');
  });

  it('无用量/无压缩时不造值，仅展示窗口与未知提示', () => {
    const guidance = buildContextBudgetGuidance({ metadata: {} } as never);
    expect(guidance).not.toBeNull();
    expect(guidance?.text).toContain('上次请求输入：尚未记录');
    expect(guidance?.text).toContain('已发生上下文压缩：0 次');
    expect(guidance?.text).not.toContain('会话累计用量');
    expect(guidance?.lastPromptTokens).toBeUndefined();
    expect(guidance?.usedRatio).toBeUndefined();
  });
});
