/**
 * Issue #2814 二次修复：CompactionOrchestrator blocking/background 路径也必须过有效收益判据。
 */
import { describe, expect, it } from 'bun:test';
import type { ChatMessage } from '../../src/ai/models/types';
import {
  CompactionOrchestrator,
  type CompactionOutcome,
} from '../../src/context/compaction/CompactionOrchestrator';

function triggerPreEvaluated() {
  return {
    decision: 'trigger' as const,
    rawInputTokens: 4000,
    uncalibratedTotal: 4000,
    calibratedTotal: 4000,
    estimateLowerBound: false,
    maxTokens: 1,
    ratio: 4000,
  };
}

function makeOrchWithTinyReduction() {
  const orch = new CompactionOrchestrator();
  const priv = orch as unknown as {
    _doCompact: (...args: unknown[]) => Promise<CompactionOutcome>;
  };
  const original = priv._doCompact;
  priv._doCompact = async (msgs: unknown) => {
    const list = msgs as ChatMessage[];
    const next = list.map((m, index) =>
      index === list.length - 1 && typeof m.content === 'string'
        ? { ...m, content: m.content.slice(0, -5) }
        : m
    );
    return { messages: next, applied: true };
  };
  return {
    orch,
    restore: () => {
      priv._doCompact = original;
    },
  };
}

describe('CompactionOrchestrator blocking/background 有效收益 (#2814)', () => {
  it('0.1% 微压（非 skipTier3Sync）不再记 applied', async () => {
    const { orch, restore } = makeOrchWithTinyReduction();
    const messages = [
      { role: 'system', content: 's'.repeat(2_000) },
      { role: 'user', content: 'u'.repeat(2_000) },
    ] as ChatMessage[];
    try {
      const result = await orch.compact(
        messages,
        { model: 'test-model', sessionId: 'sess-effective-orch' },
        { preEvaluated: triggerPreEvaluated() }
      );
      expect(result.applied).toBe(false);
    } finally {
      restore();
    }
  });
});
