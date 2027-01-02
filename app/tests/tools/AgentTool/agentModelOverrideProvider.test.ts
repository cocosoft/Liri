/**
 * 子代理 model 覆盖的 provider 路由回归（issue #1000）。
 */
import { afterEach, beforeEach, describe, expect, test } from 'bun:test';
import type { AIProvider, ChatResponse } from '@modules/ai';
import {
  AgentTool,
  setAgentToolManager,
} from '@openliri/tool-agent/AgentTool/AgentTool';
import { resetAgentRunLedger } from '@openliri/tool-agent/AgentTool/AgentRunLedger';
import { SubAgentEngine } from '@openliri/tool-agent/AgentTool/SubAgentEngine';
import {
  getAiRuntimePort,
  registerAiRuntimePort,
  type AiRuntimePort,
} from '@openliri/infra/utils/aiContract/runtimePort';
import type { Tool } from '../../../src/tools/types/Tool';
import { ToolExecutionStatus } from '../../../src/tools/types/ToolResult';

function fakeTool(name: string): Tool {
  return {
    name,
    getInfo: () => ({ name, description: `${name} tool`, params: [] }),
  } as unknown as Tool;
}

function makeProvider(id: string, calls: string[]): AIProvider {
  return {
    id,
    displayName: id,
    chat: async () => {
      calls.push(id);
      return {
        content: 'done',
        usage: { prompt_tokens: 1, completion_tokens: 1, total_tokens: 2 },
      } as unknown as ChatResponse;
    },
    chatStream: async function* (): AsyncGenerator<
      string,
      ChatResponse,
      unknown
    > {
      return { content: '' } as ChatResponse;
    },
    listModels: async () => [id],
    validateConfig: () => ({ valid: true, errors: [], warnings: [] }),
  } as unknown as AIProvider;
}

describe('子代理 model 覆盖 provider 路由（issue #1000）', () => {
  let originalRuntime: AiRuntimePort;
  let previousDisableFork: string | undefined;

  beforeEach(() => {
    originalRuntime = getAiRuntimePort();
    previousDisableFork = process.env['DISABLE_FORK_SUBAGENT'];
    resetAgentRunLedger();
    setAgentToolManager(() => [fakeTool('grep')]);
  });

  afterEach(() => {
    registerAiRuntimePort(originalRuntime);
    if (previousDisableFork === undefined) {
      delete process.env['DISABLE_FORK_SUBAGENT'];
    } else {
      process.env['DISABLE_FORK_SUBAGENT'] = previousDisableFork;
    }
    setAgentToolManager(() => []);
    resetAgentRunLedger();
  });

  function installRuntime(providerA: AIProvider, providerB: AIProvider): void {
    registerAiRuntimePort({
      ...originalRuntime,
      resolveModelRoute: async () => 'route-model',
      providerRegistry: {
        get: () => providerA,
        getByModel: (model: string) =>
          model === 'override-model'
            ? providerB
            : model === 'route-model'
              ? providerA
              : undefined,
        getDefaultProvider: () => providerA,
      },
    });
  }

  function installRuntimeWithUnavailableOverride(
    routeProvider: AIProvider
  ): void {
    registerAiRuntimePort({
      ...originalRuntime,
      resolveModelRoute: async () => 'route-model',
      providerRegistry: {
        get: () => routeProvider,
        getByModel: (model: string) =>
          model === 'route-model' ? routeProvider : undefined,
        getDefaultProvider: () => routeProvider,
        resolveModelToProviderId: (model: string) =>
          model === 'unavailable-model' ? 'openai' : undefined,
        getModelProviderLabel: () => 'OpenAI',
      },
    });
  }

  function installRuntimeWithoutOverrideMapping(
    routeProvider: AIProvider
  ): void {
    registerAiRuntimePort({
      ...originalRuntime,
      resolveModelRoute: async () => 'route-model',
      providerRegistry: {
        get: () => routeProvider,
        getByModel: (model: string) =>
          model === 'route-model' ? routeProvider : undefined,
        getDefaultProvider: () => routeProvider,
      },
    });
  }

  test('直调路径按覆盖模型命中 providerB', async () => {
    const calls: string[] = [];
    const providerA = makeProvider('provider-a', calls);
    const providerB = makeProvider('provider-b', calls);
    installRuntime(providerA, providerB);
    process.env['DISABLE_FORK_SUBAGENT'] = 'true';

    const tool = new AgentTool();
    const result = await tool.execute({
      description: '简单任务',
      prompt: '做个简单事',
      model: 'override-model',
    });
    expect(result.status).toBe(ToolExecutionStatus.SUCCESS);
    expect(calls).toEqual(['provider-b']);
  });

  test('引擎路径按覆盖模型命中 providerB', async () => {
    const calls: string[] = [];
    const providerA = makeProvider('provider-a', calls);
    const providerB = makeProvider('provider-b', calls);
    installRuntime(providerA, providerB);

    const engine = new SubAgentEngine();
    const result = await engine.execute({
      agentId: 'override-provider-agent',
      systemPrompt: 'P',
      messages: [{ role: 'user', content: 'hi' }],
      tools: [],
      toolInstances: new Map(),
      maxTurns: 1,
      model: 'override-model',
    });
    expect(result.completed).toBe(true);
    expect(calls).toEqual(['provider-b']);
  });

  test('直调路径：覆盖模型有映射但供应商不可用 ⇒ 可读失败，不回退路由 Provider', async () => {
    const calls: string[] = [];
    const providerA = makeProvider('provider-a', calls);
    installRuntimeWithUnavailableOverride(providerA);
    process.env['DISABLE_FORK_SUBAGENT'] = 'true';

    const tool = new AgentTool();
    const result = await tool.execute({
      description: '简单任务',
      prompt: '做个简单事',
      model: 'unavailable-model',
    });

    expect(result.status).toBe(ToolExecutionStatus.FAILURE);
    expect(String(result.error)).toContain('OpenAI');
    expect(String(result.error)).toContain('unavailable-model');
    expect(calls).toEqual([]);
  });

  test('引擎路径：覆盖模型有映射但供应商不可用 ⇒ 可读失败，不回退路由 Provider', async () => {
    const calls: string[] = [];
    const providerA = makeProvider('provider-a', calls);
    installRuntimeWithUnavailableOverride(providerA);

    const engine = new SubAgentEngine();
    const result = await engine.execute({
      agentId: 'unavailable-override-agent',
      systemPrompt: 'P',
      messages: [{ role: 'user', content: 'hi' }],
      tools: [],
      toolInstances: new Map(),
      maxTurns: 1,
      model: 'unavailable-model',
    });

    expect(result.completed).toBe(false);
    expect(String(result.error)).toContain('OpenAI');
    expect(calls).toEqual([]);
  });

  test('引擎路径：覆盖模型无归属映射 ⇒ 可读失败，不把未知模型发给路由 Provider', async () => {
    const calls: string[] = [];
    const providerA = makeProvider('provider-a', calls);
    installRuntimeWithoutOverrideMapping(providerA);

    const engine = new SubAgentEngine();
    const result = await engine.execute({
      agentId: 'unmapped-override-agent',
      systemPrompt: 'P',
      messages: [{ role: 'user', content: 'hi' }],
      tools: [],
      toolInstances: new Map(),
      maxTurns: 1,
      model: 'native-only-model',
    });

    expect(result.completed).toBe(false);
    expect(String(result.error)).toContain('native-only-model');
    expect(String(result.error)).toContain('归属映射');
    expect(calls).toEqual([]);
  });
});
