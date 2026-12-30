/**
 * AgentTool 简单任务直调使用 AGENT 路由键回归（issue #2573）。
 */
import { afterEach, beforeEach, describe, expect, test } from 'bun:test';
import {
  AgentTool,
  setAgentToolManager,
} from '@openliri/tool-agent/AgentTool/AgentTool';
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
import { RouteKey } from '@modules/ai';

describe('AgentTool 直调路由键（issue #2573）', () => {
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

  test('短 prompt 简单任务解析 AGENT 模型而不是 CHAT', async () => {
    const keys: string[] = [];
    const provider = {
      id: 'fake-route',
      displayName: 'Fake Route',
      chat: async () => ({ content: 'ok', stop_reason: 'stop' as const }),
    } as unknown as AIProvider;
    registerAiRuntimePort({
      ...originalRuntime,
      resolveModelRoute: async (key: string) => {
        keys.push(key);
        return 'fake-model';
      },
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
      await tool.execute({ description: '简单任务', prompt: '短任务' });
      expect(keys).toContain(RouteKey.AGENT);
      expect(keys).not.toContain(RouteKey.CHAT);
    } finally {
      if (originalPort) registerToolAccessPort(originalPort);
    }
  });
});
