// MIT License
// Copyright (c) 2026 190615273@qq.com

/**
 * P1-C8（2026-12-11）：收尾总结指令必须按**事实**分家。
 *
 * 现场：`SUMMARY_CHECKLIST` 第 3 项「若要继续，最少需要哪几步（≤3 步）」在
 * **真轮次耗尽**与**守卫强制收敛**两条路径都会注入，而强制收敛的续跑只需用户回一句
 * 「继续」—— 再让模型列步骤既噪音又与收尾文案「可直接回复「继续」接着推进」矛盾。
 */
import { describe, expect, it } from 'bun:test';
import { captureMaxIterationsSummary } from '../../src/chat/maxIterationsSummary';
import type { ChatMessage } from '@modules/ai';

/** 捕获注入给模型的总结指令（列表最后一条即指令消息） */
async function captureInstruction(
  forceConvergeReason?: string
): Promise<string> {
  let instruction = '';
  const summary = await captureMaxIterationsSummary({
    messages: [],
    ...(forceConvergeReason ? { forceConvergeReason } : {}),
    maxIterations: 30,
    sessionId: 'session_test',
    send: async (messages: ChatMessage[]) => {
      instruction = String(messages[messages.length - 1]?.content ?? '');
      return { content: '已完成部分检索；剩余结论待汇总。' };
    },
  });
  // 总结正文原样返回（清洗不应改动普通文本）
  expect(summary).toBe('已完成部分检索；剩余结论待汇总。');
  return instruction;
}

describe('captureMaxIterationsSummary：收尾指令按事实分家', () => {
  it('真轮次耗尽 ⇒ 说明「轮次已用尽」，并保留「最少几步」清单', async () => {
    const instruction = await captureInstruction();
    expect(instruction).toContain('工具轮次已用尽');
    expect(instruction).toContain('若要继续，最少需要哪几步');
  });

  it('守卫强制收敛 ⇒ 说明「不是轮次用尽」，且不再要求列续跑步骤', async () => {
    const instruction = await captureInstruction('exploration_fatigue');
    expect(instruction).toContain('收敛策略');
    expect(instruction).toContain('无需列续跑步骤');
    expect(instruction).not.toContain('若要继续，最少需要哪几步');
  });
});
