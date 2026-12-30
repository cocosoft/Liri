/**
 * 子代理工具失败时 progress 事件与 TOOL_CALL_END 口径一致回归（issue #2599）。
 */
import { describe, expect, test, beforeEach, afterEach } from 'bun:test';
import type { AIProvider, ChatResponse } from '@modules/ai';
import { resetAgentRunLedger } from '@openliri/tool-agent/AgentTool/AgentRunLedger';
import {
  SubAgentEngine,
  type SubAgentProgressEvent,
} from '@openliri/tool-agent/AgentTool/SubAgentEngine';

function makeFakeProvider(): AIProvider {
  let call = 0;
  return {
    id: 'fake-provider',
    displayName: 'fake',
    chat: async () => {
      call += 1;
      if (call === 1) {
        return {
          content: '',
          tool_calls: [
            { id: 'tc-missing', name: 'nonexistent_tool_xyz', arguments: {} },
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
  };
}

describe('子代理 progress 失败口径（issue #2599）', () => {
  beforeEach(() => {
    resetAgentRunLedger();
  });
  afterEach(() => {
    resetAgentRunLedger();
  });

  test('工具缺失 ok=false ⇒ progress 事件携带 ok=false/status=failed 且消息为失败', async () => {
    const progress: SubAgentProgressEvent[] = [];
    const engine = new SubAgentEngine({
      llmClientOverride: makeFakeProvider(),
    });
    await engine.execute(
      {
        agentId: 'progress-status::t1',
        systemPrompt: '测试',
        messages: [{ role: 'user', content: 'hi' }],
        tools: [],
        toolInstances: new Map(),
        maxTurns: 3,
        model: 'fake-model',
        toolContext: { sessionId: 'sess-status' } as never,
      },
      (event) => progress.push(event)
    );
    const toolResult = progress.find((e) => e.type === 'tool_result');
    expect(toolResult).toBeDefined();
    expect(toolResult?.ok).toBe(false);
    expect(toolResult?.status).toBe('failed');
    expect(toolResult?.message).toContain('失败');
  });
});
