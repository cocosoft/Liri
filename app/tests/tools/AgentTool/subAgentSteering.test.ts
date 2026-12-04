/**
 * P0-1（批次1，2026-12-04）：子代理 steering 接线回归。
 *
 * 修复前：`ReActLoop` 在「外部抓取卡住 / 探索预算到顶 / 探索疲劳」时 `queueSteering()`，
 * 但 `SubAgentLoop` 未覆写 `onSteering`（默认 no-op）⇒ 条目被移出队列后**静默丢弃**，
 * 模型永远收不到纠偏指令。
 *
 * 采集方式：复用 `SubAgentEngineConfig.llmClientOverride` 注入缝（同
 * `subAgentCircuitBreaker.test.ts`），不触网、不读真实 DB。
 * 触发路径：连续 3 轮相同 `web_fetch` 参数 ⇒ 骨架判定"外部获取卡住"并注入求助 steering。
 */
import {
  describe,
  test,
  expect,
  beforeAll,
  afterAll,
  beforeEach,
  afterEach,
} from 'bun:test';
import type { AIProvider, ChatResponse } from '@modules/ai';
import { PermissionManager, PermissionMode } from '@openliri/infra/permission';
import { SubAgentEngine } from '@openliri/tool-agent/AgentTool/SubAgentEngine';
import { resetAgentRunLedger } from '@openliri/tool-agent/AgentTool/AgentRunLedger';
import { resetDailyBudgetForTest } from '@modules/query/DailyBudgetManager';
import type { Tool } from '../../../src/tools/types/Tool';

const SID = 'sess-p01-steering';

/** 本文件只测 steering 注入，不测授权面 —— 显式 bypass 并在 afterAll 还原。 */
let originalPermissionMode: PermissionMode;
beforeAll(() => {
  const pm = PermissionManager.getInstance();
  originalPermissionMode = pm.getMode();
  pm.setMode(PermissionMode.BYPASS);
});
afterAll(() => {
  PermissionManager.getInstance().setMode(originalPermissionMode);
});

interface CapturedMessage {
  role?: unknown;
  content?: unknown;
  fragmentKind?: unknown;
}

/**
 * 前 3 轮返回相同 `web_fetch` 调用（触发外部求助 steering），第 4 轮收尾。
 * 每次 `chat()` 前对 messages 做浅快照，供断言"注入前后模型看到了什么"。
 */
function makeProvider(captured: CapturedMessage[][]): AIProvider {
  let callIndex = 0;
  return {
    id: 'fake-steering-provider',
    displayName: 'fake-steering',
    chat: async (messages: unknown) => {
      const snapshot = (messages as CapturedMessage[]).map((m) => ({
        role: m.role,
        content: m.content,
        fragmentKind: m.fragmentKind,
      }));
      captured.push(snapshot);
      callIndex++;
      if (callIndex <= 3) {
        return {
          content: '',
          tool_calls: [
            {
              id: `call-${callIndex}`,
              name: 'web_fetch',
              arguments: { url: 'https://example.com/a' },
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
  };
}

describe('P0-1 子代理 steering 注入', () => {
  beforeEach(() => {
    resetAgentRunLedger();
    resetDailyBudgetForTest();
  });
  afterEach(() => {
    resetAgentRunLedger();
    resetDailyBudgetForTest();
  });

  test('外部抓取连续同参 3 轮 ⇒ 纠偏 steering 进入下一轮模型输入', async () => {
    const captured: CapturedMessage[][] = [];
    const engine = new SubAgentEngine({
      llmClientOverride: makeProvider(captured),
    });
    const tool = {
      name: 'web_fetch',
      execute: async () => ({ success: true, output: 'ok' }),
    } as unknown as Tool;

    const result = await engine.execute({
      agentId: 'p01-steering',
      systemPrompt: '你是测试 worker',
      messages: [{ role: 'user', content: '抓取内容' }],
      tools: [],
      toolInstances: new Map([['web_fetch', tool]]),
      maxTurns: 8,
      model: 'fake-model',
      toolContext: { sessionId: SID } as never,
    });

    expect(result.completed).toBe(true);
    // 第 4 次请求应看到第 3 轮结尾注入的 steering
    expect(captured.length).toBeGreaterThanOrEqual(4);
    const steering = captured[3].find((m) => m.fragmentKind === 'steering');
    expect(steering).toBeDefined();
    expect(String(steering?.content ?? '').startsWith('[STEERING] ')).toBe(
      true
    );

    // 负向对照：前 3 轮模型输入中不得出现 steering（只在触发后注入）
    const beforeTrigger = captured
      .slice(0, 3)
      .every((round) => round.every((m) => m.fragmentKind !== 'steering'));
    expect(beforeTrigger).toBe(true);
  });
});
