/**
 * 子代理 wire 工具名解析回归（issue #1229）。
 */
import {
  afterAll,
  afterEach,
  beforeAll,
  beforeEach,
  describe,
  expect,
  test,
} from 'bun:test';
import type { AIProvider, ChatResponse } from '@modules/ai';
import { PermissionManager, PermissionMode } from '@openliri/infra/permission';
import { SubAgentEngine } from '@openliri/tool-agent/AgentTool/SubAgentEngine';
import { resetAgentRunLedger } from '@openliri/tool-agent/AgentTool/AgentRunLedger';
import type { Tool } from '../../../src/tools/types/Tool';

let originalPermissionMode: PermissionMode;
beforeAll(() => {
  const pm = PermissionManager.getInstance();
  originalPermissionMode = pm.getMode();
  pm.setMode(PermissionMode.BYPASS);
});
afterAll(() => {
  PermissionManager.getInstance().setMode(originalPermissionMode);
});

describe('SubAgentEngine wire 工具名解析（issue #1229）', () => {
  beforeEach(() => resetAgentRunLedger());
  afterEach(() => resetAgentRunLedger());

  test('模型回传 wire 名 calendar_add ⇒ 执行真名 calendar:add 工具', async () => {
    let chatCalls = 0;
    let toolCalls = 0;
    const provider = {
      id: 'fake-wire-provider',
      displayName: 'fake-wire',
      chat: async () => {
        chatCalls++;
        if (chatCalls === 1) {
          return {
            content: '',
            tool_calls: [
              {
                id: 'tc-1',
                name: 'calendar_add',
                arguments: { n: 1 },
              },
            ],
            usage: { prompt_tokens: 1, completion_tokens: 1, total_tokens: 2 },
          } as unknown as ChatResponse;
        }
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
      listModels: async () => ['fake-model'],
      validateConfig: () => ({ valid: true, errors: [], warnings: [] }),
    } as unknown as AIProvider;

    const tool = {
      name: 'calendar:add',
      execute: async () => {
        toolCalls++;
        return { success: true, output: 'added' };
      },
    } as unknown as Tool;

    const engine = new SubAgentEngine({ llmClientOverride: provider });
    const result = await engine.execute({
      agentId: 'wire-name-agent',
      systemPrompt: '你是测试 worker',
      messages: [{ role: 'user', content: '添加日程' }],
      tools: [
        {
          type: 'function',
          function: {
            name: 'calendar_add',
            description: 'add event',
            parameters: { type: 'object', properties: {} },
          },
        },
      ],
      toolInstances: new Map([['calendar:add', tool]]),
      maxTurns: 3,
      model: 'fake-model',
      toolContext: { sessionId: 'sess-wire' } as never,
    });

    expect(result.completed).toBe(true);
    expect(toolCalls).toBe(1);
  });
});
