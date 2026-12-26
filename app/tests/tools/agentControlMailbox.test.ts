/**
 * `followup_task` 对真实 AgentTool 活跃 run 的信箱投递（WF-P2-2 尾项收紧）：
 * 不依赖 teammate 注册（无 name / 短 prompt 的后台 run 也可排队），
 * 消息在引擎下一轮 `messageSource` 被消费；run 结束后不再声称可投递。
 */
import { afterEach, describe, expect, it } from 'bun:test';
import {
  AgentTool,
  setAgentToolManager,
} from '@openliri/tool-agent/AgentTool/AgentTool';
import {
  getAgentRunLedger,
  resetAgentRunLedger,
} from '@openliri/tool-agent/AgentTool/AgentRunLedger';
import {
  getToolAccessPort,
  registerToolAccessPort,
  type ToolAccessPort,
} from '@openliri/infra/utils/toolContract/toolAccessPort';
import { createAgentControlTools } from '../../src/tools/agentControlTools';

const SESSION = 'sess-agent-mailbox';

function waitFor(predicate: () => boolean, timeoutMs = 500): Promise<void> {
  return new Promise((resolve, reject) => {
    const start = Date.now();
    const tick = () => {
      if (predicate()) {
        resolve();
        return;
      }
      if (Date.now() - start >= timeoutMs) {
        reject(new Error('waitFor timeout'));
        return;
      }
      setTimeout(tick, 5);
    };
    tick();
  });
}

describe('followup_task：真实 AgentTool 活跃 run 信箱投递', () => {
  let originalPort: ToolAccessPort | null = null;
  try {
    originalPort = getToolAccessPort();
  } catch {
    originalPort = null;
  }

  afterEach(() => {
    resetAgentRunLedger();
    setAgentToolManager(() => []);
    if (originalPort) registerToolAccessPort(originalPort);
  });

  it('后台 run：followup_task 经 AgentTool.deliverMessage 入信箱，引擎下一轮消费', async () => {
    resetAgentRunLedger();
    setAgentToolManager(() => []);
    const tool = new AgentTool();
    let startedResolve!: () => void;
    const started = new Promise<void>((resolve) => {
      startedResolve = resolve;
    });
    let release!: () => void;
    const gate = new Promise<void>((resolve) => {
      release = resolve;
    });
    let messageSource:
      | (() => Array<{ role: 'user'; content: string }>)
      | undefined;

    Reflect.set(tool, 'engine', {
      execute: async (params: {
        messageSource?: () => Array<{ role: 'user'; content: string }>;
      }) => {
        messageSource = params.messageSource;
        startedResolve();
        await gate;
        return { output: 'bg-done', completed: true };
      },
      abort: () => false,
      ownerSessionId: () => undefined,
      getActiveAgents: () => [],
    });
    Reflect.set(tool, 'notifyYieldSettlement', async () => undefined);
    Reflect.set(tool, 'resolveAgentDescriptor', async () => ({
      ok: true,
      source: 'builtin',
      systemPrompt: 'P',
    }));

    registerToolAccessPort({
      resolveAgentToolInstance: () => tool as never,
      getToolCategory: () => 'agent',
    });

    const startedResult = await tool.execute(
      {
        description: '后台任务',
        prompt: '做点事',
        run_in_background: true,
      },
      { sessionId: SESSION } as unknown as Parameters<AgentTool['execute']>[1]
    );
    expect(startedResult.status).toBe('success');
    const agentId = (startedResult.metadata as { agentId: string }).agentId;
    expect(agentId).toBeTruthy();
    await started;

    const followup = createAgentControlTools().find(
      (item) => item.name === 'followup_task'
    )!;
    const delivered = await followup.execute(
      { agentId, prompt: '补充检查边界' },
      { sessionId: SESSION } as never
    );
    expect(delivered.success).toBe(true);
    expect((delivered.data as { queued?: boolean }).queued).toBe(true);

    expect(messageSource?.()).toEqual([
      { role: 'user', content: '补充检查边界' },
    ]);
    // 已消费的消息不再重复注入
    expect(messageSource?.()).toEqual([]);

    release();
    await waitFor(
      () =>
        !getAgentRunLedger()
          .listActive()
          .some((a) => a.id === agentId)
    );
    const afterEnd = tool.deliverMessage(agentId, '结束后投递');
    expect(afterEnd.delivered).toBe(false);
  });
});
