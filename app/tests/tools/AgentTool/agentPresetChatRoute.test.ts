/**
 * #2975：verification 预设显式 routeKey=chat 必须覆盖 modelTaskType=agent。
 */
import { afterEach, beforeEach, describe, expect, test } from 'bun:test';
import {
  AgentTool,
  setAgentToolManager,
} from '@openliri/tool-agent/AgentTool/AgentTool';
import {
  getAiRuntimePort,
  registerAiRuntimePort,
  type AiRuntimePort,
} from '@openliri/infra/utils/aiContract/runtimePort';
import type { AIProvider } from '@openliri/infra/utils/aiContract';
import { RouteKey } from '@modules/ai';
import { ToolExecutionStatus } from '../../../src/tools/types/ToolResult';
import type { Tool } from '../../../src/tools/types/Tool';

function fakeTool(name: string): Tool {
  return {
    name,
    getInfo: () => ({ name, description: `${name} tool`, params: [] }),
  } as unknown as Tool;
}

describe('#2975 子代理预设显式 routeKey 优先', () => {
  let originalRuntime: AiRuntimePort;

  beforeEach(() => {
    originalRuntime = getAiRuntimePort();
    setAgentToolManager(() => [fakeTool('grep')]);
  });

  afterEach(() => {
    registerAiRuntimePort(originalRuntime);
    setAgentToolManager(() => []);
  });

  test('verification 走 CHAT 路由而不是 AGENT', async () => {
    const keys: string[] = [];
    const provider = {
      id: 'fake-preset-route',
      displayName: 'Fake Preset Route',
      chat: async () => ({ content: 'ok', stop_reason: 'stop' as const }),
    } as unknown as AIProvider;
    registerAiRuntimePort({
      ...originalRuntime,
      resolveModelRoute: async (key: string) => {
        keys.push(key);
        return key === RouteKey.CHAT ? 'chat-model' : 'agent-model';
      },
      providerRegistry: {
        get: () => provider,
        getByModel: () => provider,
        getDefaultProvider: () => provider,
      },
    });

    const tool = new AgentTool();
    const calls: Array<{ model?: string }> = [];
    Reflect.set(tool, 'resolveAgentDescriptor', async () => ({
      ok: true,
      source: 'role-store',
      systemPrompt: 'ROLE',
    }));
    Reflect.set(tool, 'engine', {
      execute: async (params: { model?: string }) => {
        calls.push({ model: params.model });
        return {
          output: 'ok',
          completed: true,
          timedOut: false,
          tokenUsage: { totalTokens: 1 },
        };
      },
      abort: () => true,
      ownerSessionId: () => undefined,
    });

    const result = await tool.execute({
      description: '验证',
      prompt: '运行验证并报告证据',
      subagent_type: 'verification',
    });

    expect(result.status).toBe(ToolExecutionStatus.SUCCESS);
    expect(keys).toContain(RouteKey.CHAT);
    expect(keys).not.toContain(RouteKey.AGENT);
    expect(calls).toHaveLength(1);
    expect(calls[0]?.model).toBe('chat-model');
  });
});
