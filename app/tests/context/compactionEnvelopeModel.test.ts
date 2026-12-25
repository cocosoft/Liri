import { describe, expect, it } from 'bun:test';
import { CompactionOrchestrator } from '../../src/context/compaction/CompactionOrchestrator';
import {
  getCompactionRuntimePort,
  hasCompactionRuntimePort,
  registerCompactionRuntimePort,
} from '../../../packages/context-engine/src/context-engine/compactionRuntimePort';
import type { ChatMessage } from '@modules/ai';

const MOCK_SUMMARY = JSON.stringify({
  task_overview: 'task',
  current_state: 'state',
  important_discoveries: 'facts',
  next_steps: 'next',
  context_to_preserve: 'keep',
});

function bigHistory(): ChatMessage[] {
  return [
    { role: 'system', content: '你是助手，保持中文。' },
    ...Array.from({ length: 6 }, (_, i) => ({
      role: 'user' as const,
      content: `第 ${i + 1} 轮 ${'你'.repeat(8000)}`,
    })),
  ];
}

function runFull(orch: CompactionOrchestrator) {
  return (
    orch as unknown as {
      runFullCompaction: (
        messages: ChatMessage[],
        ctx: { model: string; sessionId?: string; configOverride?: number },
        signal?: AbortSignal
      ) => Promise<{
        messages: ChatMessage[];
        applied: boolean;
        summaryEnvelope?: { model: string; structured: boolean };
      }>;
    }
  ).runFullCompaction.bind(orch);
}

describe('压缩摘要信封记录实际摘要路由模型', () => {
  it('独立 summary 路由生效时 envelope.model 记录摘要模型而非主模型', async () => {
    const previousPort = hasCompactionRuntimePort()
      ? getCompactionRuntimePort()
      : null;
    registerCompactionRuntimePort({
      getAiService: async () => ({
        default: {
          generate: async () => ({ content: MOCK_SUMMARY }),
        },
      }),
      getModelRouter: async () => ({
        getTasks: () => ({ summary: 'summary-route' }),
        resolveAsync: async () => 'fast-summary-model',
      }),
      getUsdState: async () => ({ usedUsd: 0, limitUsd: undefined }),
      getEscalationSignals: async () => ({
        entropyPercent: null,
        thresholdPct: 100,
      }),
    });
    const seenModels: string[] = [];
    try {
      const orch = new CompactionOrchestrator({
        aiService: {
          generate: async (_msgs: ChatMessage[], model: string) => {
            seenModels.push(model);
            return { content: MOCK_SUMMARY };
          },
        },
      });
      const result = await runFull(orch)(bigHistory(), {
        model: 'main-model',
        sessionId: 's-envelope',
      });
      expect(result.applied).toBe(true);
      expect(seenModels.length).toBeGreaterThan(0);
      expect(seenModels.every((m) => m === 'fast-summary-model')).toBe(true);
      expect(result.summaryEnvelope?.model).toBe('fast-summary-model');
    } finally {
      if (previousPort) registerCompactionRuntimePort(previousPort);
    }
  });
});
