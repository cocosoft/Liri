/**
 * P0-2（#1817 补线，2026-12-29）：TAOR 路径的模型主动压缩钩子。
 *
 * 钉死：
 *  - `TAORLoop.beforeReasoning` 调用 `deps.maybeCompactModelRequested`；
 *  - 钩子返回非空数组 ⇒ 替换循环 `messages`；
 *  - 返回 null ⇒ 消息不变；
 *  - 钩子抛错 ⇒ 捕获（不阻断 beforeReasoning）。
 *  - 未注入钩子 ⇒ 无操作（默认零行为变更）。
 */
import { describe, expect, test } from 'bun:test';
import type { ChatMessage } from '@openliri/infra/utils/aiContract';
import { configManager } from '@openliri/infra/config';
import { MODEL_COMPACTION_SETTINGS_KEY } from '@openliri/infra/config/modelCompactionSetting';
import {
  clearAllModelCompactionRequestsForTest,
  registerModelCompactionRequest,
} from '@modules/compaction';
import { createChatAgentLoop } from '../../src/chat/createAgentLoop';
import { buildTAORContextFor } from '../../src/chat/manager/taorContextWiring';
import { createTAORLoopDeps } from '@modules/query';
import type { QueryEngine } from '@modules/query';

/** 与既有 TAOR 测试同款空引擎（构造期不调用） */
const NO_ENGINE = {} as unknown as QueryEngine;

type LoopInternals = {
  messages: ChatMessage[];
  deps: ReturnType<typeof createTAORLoopDeps>;
  beforeReasoning(): Promise<void>;
};

function makeLoop(sessionId: string): LoopInternals {
  return createChatAgentLoop({
    mode: 'batch',
    queryEngine: NO_ENGINE,
    config: { sessionId, enableCheckpoint: false },
  }) as unknown as LoopInternals;
}

function baseDeps(
  overrides: Partial<Parameters<typeof createTAORLoopDeps>[0]> = {}
): ReturnType<typeof createTAORLoopDeps> {
  return createTAORLoopDeps({
    callModel: async function* () {},
    executeTools: async () => [],
    persistMessages: async () => {},
    ...overrides,
  });
}

const ORIGINAL: ChatMessage[] = [{ role: 'user', content: 'original history' }];

describe('TAOR 模型主动压缩钩子（#1817 补线）', () => {
  test('钩子返回压缩后的消息 ⇒ 替换循环 messages', async () => {
    const loop = makeLoop('sess-taor-compact-1');
    loop.messages = [...ORIGINAL];
    const compacted: ChatMessage[] = [
      { role: 'user', content: 'compacted summary' },
    ];
    let received: ChatMessage[] | undefined;
    loop.deps = baseDeps({
      maybeCompactModelRequested: async (messages) => {
        received = messages;
        return compacted;
      },
    });

    await loop.beforeReasoning();

    expect(received).toBeDefined();
    expect(received?.length).toBe(1);
    expect(loop.messages).toBe(compacted);
  });

  test('钩子返回 null ⇒ 消息保持不变', async () => {
    const loop = makeLoop('sess-taor-compact-2');
    loop.messages = [...ORIGINAL];
    loop.deps = baseDeps({
      maybeCompactModelRequested: async () => null,
    });

    await loop.beforeReasoning();

    expect(loop.messages).toEqual(ORIGINAL);
  });

  test('钩子抛错 ⇒ 捕获，不阻断 beforeReasoning', async () => {
    const loop = makeLoop('sess-taor-compact-3');
    loop.messages = [...ORIGINAL];
    loop.deps = baseDeps({
      maybeCompactModelRequested: async () => {
        throw new Error('compaction exploded');
      },
    });

    await expect(loop.beforeReasoning()).resolves.toBeUndefined();
    expect(loop.messages).toEqual(ORIGINAL);
  });

  test('未注入钩子 ⇒ 无操作', async () => {
    const loop = makeLoop('sess-taor-compact-4');
    loop.messages = [...ORIGINAL];
    loop.deps = baseDeps();

    await expect(loop.beforeReasoning()).resolves.toBeUndefined();
    expect(loop.messages).toEqual(ORIGINAL);
  });
});

const SUMMARY =
  '## Goal\n修复登录缺陷\n## Progress\n### Done\n- 定位根因\n## Next Steps\n- 补测试并验证';

/** 装配守卫所需的最小宿主（仅 buildTAORContextFor 构建期会触碰的成员有实际行为） */
function makeWiringHost(
  sessionId: string,
  session: Record<string, unknown>,
  events: Array<{ type: string; data: Record<string, unknown> }>,
  replaced: unknown[][]
): object {
  return {
    sessionLifecycle: {
      getSessionMetadata: () => session.metadata,
      getSessionMessages: () => [],
    },
    toolRegistry: null,
    _pendingInteractions: new Map(),
    _chatSessions: new Map([[sessionId, session]]),
    sessionGateway: {
      replaceMessages: async (_sid: string, messages: unknown[]) => {
        replaced.push(messages);
      },
    },
    _memoryManager: null,
    persistSessionMetadata: async () => {},
    getClientForModel: () => ({}),
    executeTool: async () => ({}),
    messageService: {
      createToolResultMessage: () => ({}),
      createAssistantMessage: () => ({}),
    },
    _msgPersist: { addAndPersistMessage: async () => {} },
    appendStreamEvent: async (
      _sid: string,
      event: { type: string; data?: unknown }
    ) => {
      events.push({
        type: event.type,
        data: (event.data ?? {}) as Record<string, unknown>,
      });
      return { ok: true, tailSeq: events.length };
    },
    flushPendingPersists: async () => {},
    readSessionEvents: async () => [],
    ensureDurabilityBarrier: async () => {},
    recordChatResponseUsage: () => {},
  };
}

describe('TAOR 装配桥（taorContextWiring → modelRequestedCompaction）', () => {
  test('登记压缩请求后，钩子执行受控压缩并返回压缩后的消息', async () => {
    const sid = 'sess-taor-bridge-1';
    const long = '历史工具输出与讨论细节。'.repeat(80);
    const session: Record<string, unknown> = {
      id: sid,
      metadata: { model: 'test-model' },
      messages: [
        { id: 'u1', role: 'user', content: `first ${long}`, lastEventSeq: 1 },
        {
          id: 'a1',
          role: 'assistant',
          content: `answer ${long}`,
          lastEventSeq: 2,
        },
        { id: 'u2', role: 'user', content: 'please continue', lastEventSeq: 3 },
      ],
    };
    const events: Array<{ type: string; data: Record<string, unknown> }> = [];
    const replaced: unknown[][] = [];
    const prevSetting = configManager.getConfigValue(
      MODEL_COMPACTION_SETTINGS_KEY
    );
    configManager.setConfigValue(MODEL_COMPACTION_SETTINGS_KEY, true);
    try {
      const ctx = buildTAORContextFor(
        makeWiringHost(sid, session, events, replaced),
        sid,
        [],
        undefined
      );
      expect(typeof ctx.maybeCompactModelRequested).toBe('function');

      registerModelCompactionRequest(sid, { summary: SUMMARY });
      const before = [...(session.messages as Array<Record<string, unknown>>)];
      const result = await ctx.maybeCompactModelRequested!(
        before as unknown as ChatMessage[]
      );

      expect(result).not.toBeNull();
      expect(result?.length ?? 0).toBeLessThan(before.length);
      expect((session.messages as Array<Record<string, unknown>>).length).toBe(
        result?.length ?? -1
      );
      expect(
        events.some(
          (e) =>
            e.type === 'context/compaction' && e.data.requestedBy === 'model'
        )
      ).toBe(true);
      expect(replaced.length).toBeGreaterThan(0);
    } finally {
      configManager.setConfigValue(MODEL_COMPACTION_SETTINGS_KEY, prevSetting);
      clearAllModelCompactionRequestsForTest();
    }
  });
});
