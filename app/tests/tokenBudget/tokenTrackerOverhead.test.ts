import { describe, expect, it } from 'bun:test';
import type { ContextTracker } from '@modules/query';
import { TokenBudgetController } from '@modules/tokenBudget/TokenBudgetController';
import { UnifiedTokenTracker } from '@modules/tokenBudget/UnifiedTokenTracker';
import { estimateMessagesTokens } from '@modules/ai';

function makeTracker(): UnifiedTokenTracker {
  const controller = new TokenBudgetController('deepseek-v4-flash', {
    total: 1_000_000,
    remaining: 1_000_000,
    used: 0,
  });
  return new UnifiedTokenTracker(
    controller,
    {} as unknown as ContextTracker
  );
}

describe('Phase 38：显式请求 overhead（system/tools）计入估算与校准', () => {
  it('checkBeforeRequest 将显式 overhead 计入 raw/ratio 且校准样本扣除 overhead', async () => {
    const tracker = makeTracker();
    const messages = [
      { role: 'user', content: 'hello '.repeat(200) },
      { role: 'assistant', content: 'ok '.repeat(200) },
    ];
    const base = estimateMessagesTokens(messages);
    tracker.setRequestOverheadTokens(40_000);

    const decision = await tracker.checkBeforeRequest(
      messages,
      'deepseek-v4-flash',
      4096
    );
    expect(decision.rawInputTokens).toBe(base + 40_000);
    expect(decision.uncalibratedTotal).toBe(base + 40_000 + 4096);

    tracker.recordTimingUsage(
      { inputTokens: base + 40_000, outputTokens: 10 },
      'deepseek-v4-flash'
    );
    // 扣掉 overhead 后样本 raw≈1，因子不应被 toolDefs/system 开销推高
    expect(tracker.getCalibrationFactor()).toBeCloseTo(1, 5);
  });

  it('overhead 重置后预算估算回落（无工具请求不残留上次 overhead）', async () => {
    const tracker = makeTracker();
    const messages = [{ role: 'user', content: 'hi '.repeat(100) }];
    const base = estimateMessagesTokens(messages);
    tracker.setRequestOverheadTokens(20_000);
    const withOverhead = await tracker.checkBeforeRequest(
      messages,
      'deepseek-v4-flash',
      4096
    );
    tracker.setRequestOverheadTokens(0);
    const withoutOverhead = await tracker.checkBeforeRequest(
      messages,
      'deepseek-v4-flash',
      4096
    );
    expect(withOverhead.rawInputTokens).toBe(base + 20_000);
    expect(withoutOverhead.rawInputTokens).toBe(base);
  });
});
