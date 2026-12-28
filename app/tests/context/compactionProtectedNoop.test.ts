import { describe, expect, test } from 'bun:test';
import {
  compactionOrchestrator,
  type CompactionOutcome,
} from '@modules/context';
import { addLogHandler } from '@openliri/infra/monitoring/logs/Logger';
import type { StructuredLogEntry } from '@openliri/infra/monitoring/logs/types';
import { TOOL_RESULT_PRUNE_THRESHOLD_CHARS } from '@modules/context-engine/compaction/MicroCompactionEngine';

const BIG = 'x'.repeat(TOOL_RESULT_PRUNE_THRESHOLD_CHARS + 100);

function protectedOnlyMessages(): unknown[] {
  // 最近 8 条为工作集（保留）；窗口外只有 2 条小结果 ⇒ protect 命中且无改写
  const names = ['bash', 'bash', ...Array(8).fill('grep')];
  const assistant = {
    role: 'assistant',
    content: '',
    tool_calls: names.map((name, i) => ({
      id: `c${i}`,
      function: { name },
    })),
  };
  const results = names.map((_name, i) => ({
    role: 'tool',
    tool_call_id: `c${i}`,
    content: i < 2 ? `probe-${i}` : `${BIG}-${i}`,
  }));
  return [assistant, ...results];
}

describe('Phase 34：warn 阶段 protected-only 属预期无操作', () => {
  test('返回 protected_only 标记且不落 compaction:no_effect warn', async () => {
    const entries: StructuredLogEntry[] = [];
    const stop = addLogHandler((entry) => entries.push(entry));
    let outcome: CompactionOutcome;
    try {
      outcome = await compactionOrchestrator.compact(
        protectedOnlyMessages() as never,
        { model: 'test-model', sessionId: 'sess-protected-noop' },
        {
          preEvaluated: {
            decision: 'warn',
            rawInputTokens: 45_000,
            uncalibratedTotal: 45_000,
            calibratedTotal: 45_000,
            estimateLowerBound: false,
            maxTokens: 128_000,
            ratio: 45_000 / 128_000,
          },
        }
      );
    } finally {
      stop();
    }
    expect(outcome.applied).toBe(false);
    expect(outcome.noopReason).toBe('protected_only');
    const noEffectWarns = entries.filter(
      (e) =>
        e.module === 'context:compaction:orchestrator' &&
        e.message === 'compaction:no_effect' &&
        e.level === 'warn'
    );
    expect(noEffectWarns).toHaveLength(0);
  });
});
