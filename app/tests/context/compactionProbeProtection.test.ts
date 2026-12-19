// MIT License
// Copyright (c) 2026 190615273@qq.com

/**
 * 2026-12-19（会话 `session_mxu061med045fd3b45`）：微压缩保护早期探针结果，
 * 且 warn 软信号下没有可清的大结果时**不得**回退到 Tier2 Snip 把探针连轮次一起裁掉。
 */
import { describe, expect, it } from 'bun:test';

import type { ChatMessage } from '../../src/ai/models/types';
import { CompactionOrchestrator } from '../../src/context/compaction/CompactionOrchestrator';

const SID = `sess-probe-protection-${process.pid}-${Math.random().toString(36).slice(2, 8)}`;
const BIG = 'x'.repeat(2000);

function toolRound(i: number, content: string): ChatMessage[] {
  return [
    {
      role: 'assistant',
      content: '',
      tool_calls: [{ id: `c${i}`, function: { name: 'bash' } }],
    } as unknown as ChatMessage,
    {
      role: 'tool',
      tool_call_id: `c${i}`,
      content,
    } as unknown as ChatMessage,
  ];
}

describe('warn 微压缩：保护探针结果且不回退 Snip', () => {
  it('窗口外全为受保护小结果 ⇒ 返回未应用但原样保留消息，不生成 snip 边界', async () => {
    const probe = 'docx MISSING\npptx OK\npypdf OK';
    const messages: ChatMessage[] = [
      { role: 'user', content: '任务' },
      ...Array.from({ length: 12 }, (_, i) =>
        toolRound(i, i === 2 ? probe : i < 4 ? `small-${i}` : `${BIG}-${i}`)
      ).flat(),
    ];
    const orch = new CompactionOrchestrator();
    const out = await orch.compact(
      messages,
      { model: 'test-model', sessionId: SID },
      {
        preEvaluated: {
          decision: 'warn',
          rawInputTokens: 50_000,
          uncalibratedTotal: 50_000,
          calibratedTotal: 50_000,
          estimateLowerBound: false,
          maxTokens: 128_000,
          ratio: 50_000 / 128_000,
          reason: 'message count 40 > 50',
        },
      }
    );

    expect(out.applied).toBe(false);
    expect(out.messages).toBe(messages);
    expect(
      out.messages.some((m) => String(m.content).includes('snip-boundary'))
    ).toBe(false);
    expect(out.messages.some((m) => m.content === probe)).toBe(true);
  });
});
