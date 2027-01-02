/**
 * #2976：子代理内层工具使用自己的 toolCallId，不复用父级 agent 调用的 toolUseId。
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

describe('#2976 子代理内层工具调用标识', () => {
  beforeEach(() => resetAgentRunLedger());
  afterEach(() => resetAgentRunLedger());

  test('内层工具 context.toolUseId 使用内层 toolCall.id，而不是父级 toolUseId', async () => {
    let chatCalls = 0;
    const provider = {
      id: 'fake-tool-use-id-provider',
      displayName: 'fake-tool-use-id',
      chat: async () => {
        chatCalls++;
        if (chatCalls === 1) {
          return {
            content: '',
            tool_calls: [
              {
                id: 'inner-tool-call-1',
                name: 'capture_tool',
                arguments: {},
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

    let capturedToolUseId: string | undefined;
    const tool = {
      name: 'capture_tool',
      execute: async (
        _args: Record<string, unknown>,
        context: { toolUseId?: string }
      ) => {
        capturedToolUseId = context.toolUseId;
        return { success: true, output: 'ok' };
      },
    } as unknown as Tool;

    const engine = new SubAgentEngine({ llmClientOverride: provider });
    const result = await engine.execute({
      agentId: 'tool-use-id-agent',
      systemPrompt: 'P',
      messages: [{ role: 'user', content: 'go' }],
      tools: [],
      toolInstances: new Map([['capture_tool', tool]]),
      maxTurns: 2,
      model: 'fake-model',
      toolContext: {
        sessionId: 'sess-tool-id',
        toolUseId: 'parent-agent-call-id',
      } as never,
    });

    expect(result.completed).toBe(true);
    expect(capturedToolUseId).toBe('inner-tool-call-1');
  });

  test('工具不存在 ⇒ 错误列出当前子代理可用工具，便于模型自纠', async () => {
    const tool = {
      name: 'capture_tool',
      execute: async () => ({ success: true, output: 'ok' }),
    } as unknown as Tool;
    const engine = new SubAgentEngine();
    const executeToolCall = (
      engine as unknown as {
        executeToolCall: (
          call: {
            id: string;
            name: string;
            arguments: Record<string, unknown>;
          },
          instances: Map<string, Tool>,
          context?: unknown
        ) => Promise<{ ok: boolean; content: string; failureKind?: string }>;
      }
    ).executeToolCall.bind(engine);

    const result = await executeToolCall(
      { id: 'unknown-call', name: 'file_write', arguments: {} },
      new Map([['capture_tool', tool]]),
      undefined
    );

    expect(result.ok).toBe(false);
    expect(result.failureKind).toBe('not_found');
    expect(result.content).toContain("Tool 'file_write' not found");
    expect(result.content).toContain('Available tools: capture_tool');
  });
});
