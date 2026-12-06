// MIT License
// Copyright (c) 2026 190615273@qq.com

/**
 * 2026-12-03（真机 `session_mx750bpp9ba2bf2918`）：压缩决策的**下界语义**回归。
 *
 * 现场：`rawInputTokens=128052 ≥ 窗口 128000`、`estimateLowerBound=true`，
 * 但校准因子 ≈0.83 把 `calibratedTotal` 压到 110064 ⇒ `ratio=0.86` ⇒ 误判 `warn`，
 * 于是只跑 Tier1/2、不升级 Tier3，全量历史（实测 319k）永远压不回窗口。
 *
 * 本文件钉住：**下界不可被校准因子缩小**，且"输入已 ≥ 窗口"必为 `trigger`。
 */
import { describe, expect, it } from 'bun:test';
import {
  decideCompaction,
  type CompactionDecisionInput,
} from '@modules/tokenBudget/UnifiedTokenTracker';

const LIMIT = 128_000;
const THRESHOLDS = { warn: 0.75, compact: 0.92 };

function decide(
  overrides: Partial<CompactionDecisionInput>
): ReturnType<typeof decideCompaction> {
  return decideCompaction({
    rawInputTokens: 0,
    uncalibratedTotal: 0,
    calibrationFactor: 1,
    estimateLowerBound: false,
    maxTokens: LIMIT,
    thresholds: THRESHOLDS,
    messageCount: 10,
    antiFlapping: false,
    ...overrides,
  });
}

describe('decideCompaction：下界不可被校准因子缩小', () => {
  it('真机复现：下界 128052 ≥ 窗口，因子 0.83 ⇒ trigger（不是 warn）', () => {
    const out = decide({
      rawInputTokens: 128_052,
      uncalibratedTotal: 132_148,
      calibrationFactor: 0.8328,
      estimateLowerBound: true,
    });

    expect(out.decision).toBe('trigger');
    // 校准总量不得低于下界 ⇒ ratio 至少 1.0
    expect(out.calibratedTotal).toBeGreaterThanOrEqual(128_052);
    expect(out.ratio).toBeGreaterThanOrEqual(1);
    expect(out.reason).toContain('lower bound');
  });

  it('下界 + 因子 ≥ 1.2（原设计假设）⇒ 同样 trigger', () => {
    const out = decide({
      rawInputTokens: 128_100,
      uncalibratedTotal: 132_196,
      calibrationFactor: 1.2,
      estimateLowerBound: true,
    });

    expect(out.decision).toBe('trigger');
    expect(out.ratio).toBeGreaterThanOrEqual(1.2);
  });

  it('精确估算已达窗口：因子 0.8 也不能把"已超窗"修回阈值内', () => {
    const out = decide({
      rawInputTokens: 130_000,
      uncalibratedTotal: 134_096,
      calibrationFactor: 0.8,
      estimateLowerBound: false,
    });

    expect(out.decision).toBe('trigger');
    expect(out.reason).toContain('raw input >= context window');
  });

  it('边界：精确估算 = 窗口 ⇒ 即触发（含等号）', () => {
    const out = decide({
      rawInputTokens: LIMIT,
      uncalibratedTotal: LIMIT,
      calibrationFactor: 1,
    });

    expect(out.decision).toBe('trigger');
  });
});

describe('decideCompaction：常规分档不回归', () => {
  it('校准后 81% ⇒ warn（未超窗、也非下界）', () => {
    const out = decide({
      rawInputTokens: 100_000,
      uncalibratedTotal: 104_096,
      calibrationFactor: 1,
    });

    expect(out.decision).toBe('warn');
    expect(out.ratio).toBeCloseTo(104_096 / LIMIT, 6);
  });

  it('低水位且消息数不足 ⇒ skip', () => {
    const out = decide({
      rawInputTokens: 50_000,
      uncalibratedTotal: 50_000,
      calibrationFactor: 1,
    });

    expect(out.decision).toBe('skip');
  });

  it('消息数软信号：60 条 + ratio 40% ⇒ warn（只走便宜压缩，不升级 Tier3）', () => {
    const out = decide({
      rawInputTokens: 50_000,
      uncalibratedTotal: 50_000,
      calibrationFactor: 1,
      messageCount: 60,
    });

    // 2026-12-06（真机 session_mxaxhbevc6e723c708）：消息数不能单独触发 Tier3。
    // 工具型会话消息数长期 >50，但 token 仅占窗口 30%–40% ⇒ 旧 trigger 导致压缩抖动。
    expect(out.decision).toBe('warn');
    expect(out.reason).toContain('message count');
    expect(out.reason).toContain('no Tier3');
  });

  it('反抖动覆盖消息数软信号：连续压不动 ⇒ skip', () => {
    const out = decide({
      rawInputTokens: 50_000,
      uncalibratedTotal: 50_000,
      calibrationFactor: 1,
      messageCount: 60,
      antiFlapping: true,
    });

    expect(out.decision).toBe('skip');
    expect(out.reason).toContain('anti-flapping');
    expect(out.reason).toContain('message-count');
  });

  it('反抖动在 compact 档生效（仍有 reason，便于取证）', () => {
    const out = decide({
      rawInputTokens: 120_000,
      uncalibratedTotal: 120_000,
      calibrationFactor: 1,
      antiFlapping: true,
    });

    expect(out.decision).toBe('skip');
    expect(out.reason).toContain('anti-flapping');
  });

  it('下界超窗但已连续压不动 ⇒ 明确 skip（不每轮空跑 Tier3）', () => {
    const out = decide({
      rawInputTokens: 128_052,
      uncalibratedTotal: 132_148,
      calibrationFactor: 0.8328,
      estimateLowerBound: true,
      antiFlapping: true,
    });

    expect(out.decision).toBe('skip');
    expect(out.reason).toContain('anti-flapping');
  });
});
