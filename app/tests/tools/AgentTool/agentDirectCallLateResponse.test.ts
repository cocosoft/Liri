/**
 * 直调路径 provider 晚到响应不得误报成功回归（issue #2574）。
 */
import { afterEach, beforeEach, describe, expect, test } from 'bun:test';
import {
  AgentTool,
  setAgentToolManager,
} from '@openliri/tool-agent/AgentTool/AgentTool';
import { getAgentRunLedger } from '@openliri/tool-agent/AgentTool/AgentRunLedger';
import {
  getToolAccessPort,
  registerToolAccessPort,
} from '@openliri/infra/utils/toolContract/toolAccessPort';
import {
  getAiRuntimePort,
  registerAiRuntimePort,
  type AiRuntimePort,
} from '@openliri/infra/utils/aiContract/runtimePort';
import type { AIProvider } from '@openliri/infra/utils/aiContract';
import { ToolExecutionStatus } from '../../../src/tools/types/ToolResult';

describe('AgentTool 直调晚到响应（issue #2574）', () => {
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

  test('取消后 provider 忽略 signal 仍 resolve ⇒ 任务不得成功', async () => {
    let startedResolve!: () => void;
    const started = new Promise<void>((resolve) => {
      startedResolve = resolve;
    });
    let release!: () => void;
    const gate = new Promise<void>((resolve) => {
      release = resolve;
    });
    const provider = {
      id: 'fake-late',
      displayName: 'Fake Late',
      chat: async () => {
        startedResolve();
        await gate;
        // 故意忽略 signal，模拟晚到响应
        return { content: 'late ok', stop_reason: 'stop' as const };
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
      const active = getAgentRunLedger().listActive();
      expect(active).toHaveLength(1);
      const stopped = tool.stopAgent(active[0]!.id, { privileged: true });
      expect(stopped).toBe(true);
      release();
      const result = await runPromise;
      expect(result.status).toBe(ToolExecutionStatus.FAILURE);
      expect(result.success).not.toBe(true);
    } finally {
      if (originalPort) registerToolAccessPort(originalPort);
    }
  });
});
