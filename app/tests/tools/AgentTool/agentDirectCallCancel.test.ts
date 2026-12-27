/**
 * 简单任务直调路径取消接线回归（issue #707）。
 */
import { afterEach, beforeEach, describe, expect, test } from 'bun:test';
import {
  AgentTool,
  setAgentToolManager,
} from '@openliri/tool-agent/AgentTool/AgentTool';
import { getToolAccessPort, registerToolAccessPort } from '@openliri/infra/utils/toolContract/toolAccessPort';
import {
  getAiRuntimePort,
  registerAiRuntimePort,
  type AiRuntimePort,
} from '@openliri/infra/utils/aiContract/runtimePort';
import type { AIProvider } from '@openliri/infra/utils/aiContract';
import { ToolExecutionStatus } from '../../../src/tools/types/ToolResult';

describe('AgentTool 直调路径取消（issue #707）', () => {
  let originalRuntime: AiRuntimePort;
  let previousDisableFork: string | undefined;

  beforeEach(() => {
    originalRuntime = getAiRuntimePort();
    previousDisableFork = process.env['DISABLE_FORK_SUBAGENT'];
    process.env['DISABLE_FORK_SUBAGENT'] = 'true';
    setAgentToolManager(() => []);
  });

  afterEach(() => {
    registerAiRuntimePort(originalRuntime);
    if (previousDisableFork === undefined) {
      delete process.env['DISABLE_FORK_SUBAGENT'];
    } else {
      process.env['DISABLE_FORK_SUBAGENT'] = previousDisableFork;
    }
    setAgentToolManager(() => []);
  });

  test('stopAgent 中止直调 LLM 请求：signal aborted 且终态失败', async () => {
    let capturedSignal: AbortSignal | undefined;
    let startedResolve!: () => void;
    const started = new Promise<void>((resolve) => {
      startedResolve = resolve;
    });
    let release!: () => void;
    const gate = new Promise<void>((resolve) => {
      release = resolve;
    });

    const provider = {
      id: 'fake-direct',
      displayName: 'Fake Direct',
      chat: async (
        _messages: unknown,
        options?: { signal?: AbortSignal }
      ) => {
        capturedSignal = options?.signal;
        startedResolve();
        await new Promise<void>((resolve, reject) => {
          if (options?.signal?.aborted) {
            reject(new Error('aborted'));
            return;
          }
          const onAbort = () => reject(new Error('aborted'));
          options?.signal?.addEventListener('abort', onAbort, { once: true });
          gate.then(() => {
            options?.signal?.removeEventListener('abort', onAbort);
            resolve();
          });
        });
        return { content: 'ok', stop_reason: 'stop' as const };
      },
    } as unknown as AIProvider;

    registerAiRuntimePort({
      ...originalRuntime,
      resolveModelRoute: async () => 'fake-model',
      providerRegistry: {
        get: () => provider,
        getByModel: () => provider,
        getDefaultProvider: () => provider,
      },
    });

    const tool = new AgentTool();
    let originalPort: ReturnType<typeof getToolAccessPort> | null = null;
    try {
      originalPort = getToolAccessPort();
    } catch {
      originalPort = null;
    }
    registerToolAccessPort({
      resolveAgentToolInstance: () => tool as never,
      getToolCategory: () => 'agent',
    });

    try {
      const runPromise = tool.execute({
        description: '简单任务',
        prompt: '做个简单事',
      });
      await started;

      // 通过 ledger/执行 id 无法直接取，用 execute 返回前的活跃 id 由 stopAgent 校验，
      // 这里从活跃台账读取（本用例只有一个 run）。
      const { getAgentRunLedger } = await import(
        '@openliri/tool-agent/AgentTool/AgentRunLedger'
      );
      const active = getAgentRunLedger().listActive();
      expect(active).toHaveLength(1);
      const agentId = active[0]!.id;

      const stopped = tool.stopAgent(agentId, { privileged: true });
      expect(stopped).toBe(true);
      await new Promise((r) => setTimeout(r, 20));
      try {
        expect(capturedSignal).toBeDefined();
        expect(capturedSignal?.aborted).toBe(true);
      } finally {
        release();
      }

      const result = await runPromise;
      expect(result.status).toBe(ToolExecutionStatus.FAILURE);
    } finally {
      if (originalPort) registerToolAccessPort(originalPort);
    }
  });
});
