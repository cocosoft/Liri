// MIT License
// Copyright (c) 2026 190615273@qq.com

/**
 * C7（2026-12-11 P0 核实）：batch 工厂的预算注入防回归。
 *
 * 核实结论：`mode='batch'` **不使用**流式骨架预算（`config.budget` = 上下文窗口预算），
 * 而由 `TAORLoopConfig.budgetConfig` 承担 token 预算 —— 这是设计，不是漏注入。
 *
 * 本用例钉住工厂的搬运行为：`budgetConfig` 必须原样落到 `TAORLoop.taorConfig`，
 * 缺省时为 `{}`（由 TAOR 自行取真实窗口默认值）。若将来有人在工厂里"顺手补 budget"
 * 或丢掉 `budgetConfig`，此处立即失败。
 */

import { describe, expect, it } from 'bun:test';
import { createChatAgentLoop } from '../../src/chat/createAgentLoop';
import type { QueryEngine } from '@modules/query';

/** 与既有 TAOR 测试同款空引擎（构造期不调用） */
const NO_ENGINE = {} as unknown as QueryEngine;

type BatchLoopInternals = {
  taorConfig: { budgetConfig?: Record<string, unknown> };
  config?: { budget?: unknown };
};

function internals(loop: unknown): BatchLoopInternals {
  return loop as BatchLoopInternals;
}

describe('batch 工厂的预算注入（C7 防回归）', () => {
  it('budgetConfig 原样落到 TAORLoop（防工厂改造时丢注入）', () => {
    const budgetConfig = { maxTokens: 4_096 };
    const loop = createChatAgentLoop({
      mode: 'batch',
      queryEngine: NO_ENGINE,
      config: { sessionId: 'sess-batch-budget', budgetConfig },
    });

    expect(internals(loop).taorConfig.budgetConfig).toEqual(budgetConfig);
    // 设计边界：batch 不得借用流式骨架预算（否则同一会话会出现两把尺子）
    expect(internals(loop).config?.budget).toBeUndefined();
  });

  it('未传 budgetConfig ⇒ 默认空对象（TAOR 自行取窗口默认值，不继承流式预算）', () => {
    const loop = createChatAgentLoop({
      mode: 'batch',
      queryEngine: NO_ENGINE,
      config: { sessionId: 'sess-batch-no-budget' },
    });

    expect(internals(loop).taorConfig.budgetConfig).toEqual({});
    expect(internals(loop).config?.budget).toBeUndefined();
  });
});
