import { afterAll, afterEach, beforeAll, describe, expect, it } from 'bun:test';

import { ChatSessionTeardown } from '../../src/chat/manager/sessionTeardown.js';
import type { ChatSessionTeardownDeps } from '../../src/chat/manager/sessionTeardown.js';
import { SessionPruner } from '@modules/session/SessionPruner.js';
import type { PrunerSessionStorage as SessionStorage } from '@modules/session/SessionPruner';
import { registerToolResultSessionDisposer } from '@modules/session/toolResultSessionPort.js';
import { toolResultRegistry } from '@modules/tool/ToolResultRegistry.js';

const trackedSessions: string[] = [];

beforeAll(() => {
  registerToolResultSessionDisposer(toolResultRegistry);
});

afterAll(() => {
  registerToolResultSessionDisposer(undefined);
});

afterEach(() => {
  for (const sid of trackedSessions.splice(0)) {
    toolResultRegistry.clearSession(sid);
  }
  registerToolResultSessionDisposer(toolResultRegistry);
});

function storeSession(sid: string): void {
  trackedSessions.push(sid);
  toolResultRegistry.nextRound(sid);
  toolResultRegistry.storeResult(
    sid,
    `${sid}-call-1`,
    'bash',
    { command: 'echo hi' },
    { result: 'hi' },
    1
  );
}

async function waitFor(pred: () => boolean, timeoutMs = 2000): Promise<void> {
  const start = Date.now();
  while (!pred()) {
    if (Date.now() - start > timeoutMs) throw new Error('waitFor 超时');
    await new Promise((resolve) => setTimeout(resolve, 5));
  }
}

function makeStorage(ids: string[]): SessionStorage {
  const oldDate = new Date(Date.now() - 40 * 24 * 60 * 60 * 1000);
  return {
    saveSession: async () => {},
    loadSession: async (id: string) => ({ id, updatedAt: oldDate }) as never,
    saveMessage: async () => {},
    loadMessages: async () => [],
    saveMetadata: async () => {},
    loadMetadata: async () => null,
    deleteSession: async () => {},
    listSessions: async () => ids,
    sessionExists: async () => true,
    compactSession: async () => {},
  };
}

function makeTeardown(
  stored: Array<{ id: string; metadata?: Record<string, unknown> }> = []
): ChatSessionTeardown {
  const deps = {
    getSessionLifecycle: () => ({
      deleteSession: async () => {},
      clearAllSessions: async () => {},
    }),
    getSessionGateway: () => ({ listSessions: async () => stored }),
    getCheckpointService: () => ({
      listCheckpoints: async () => [],
      deleteSessionCheckpoints: async () => {},
    }),
    dropEventLogSession: () => {},
    clearToolRound: () => {},
  } as unknown as ChatSessionTeardownDeps;

  const teardown = new ChatSessionTeardown(deps);
  const internals = teardown as unknown as {
    closeSessionPdca: () => void;
    dismissSessionInboxItems: () => Promise<void>;
  };
  internals.closeSessionPdca = () => {};
  internals.dismissSessionInboxItems = async () => {};
  return teardown;
}

describe('ToolResultRegistry 会话回收链路', () => {
  it('deleteSession 清空该会话的工具结果与轮次计数', async () => {
    const sid = 'evict-toolresult-delete';
    storeSession(sid);
    expect(toolResultRegistry.listBySession(sid)).toHaveLength(1);
    expect(toolResultRegistry.getRoundCount(sid)).toBe(1);

    await makeTeardown().deleteSession(sid);
    await waitFor(
      () =>
        toolResultRegistry.listBySession(sid).length === 0 &&
        toolResultRegistry.getRoundCount(sid) === 0
    );

    expect(toolResultRegistry.getCompressedHistory(sid)).toBe('');
  });

  it('clearAllSessions 清理目标会话并保留范围外会话', async () => {
    const inScope = ['evict-toolresult-clear-1', 'evict-toolresult-clear-2'];
    const outScope = 'evict-toolresult-clear-other';
    for (const sid of [...inScope, outScope]) storeSession(sid);

    const teardown = makeTeardown([
      { id: 'evict-toolresult-clear-1', metadata: { moduleType: 'chat' } },
      { id: 'evict-toolresult-clear-2', metadata: { moduleType: 'chat' } },
      { id: outScope, metadata: { moduleType: 'project' } },
    ]);
    await teardown.clearAllSessions('chat');
    await waitFor(() =>
      inScope.every((sid) => toolResultRegistry.listBySession(sid).length === 0)
    );

    expect(toolResultRegistry.listBySession(outScope)).toHaveLength(1);
    expect(toolResultRegistry.getRoundCount(outScope)).toBe(1);
  });

  it('SessionPruner.prune 删除的会话结果与轮次被清理', async () => {
    const sid = 'evict-toolresult-prune';
    storeSession(sid);

    const result = await new SessionPruner(makeStorage([sid]), {
      maxAgeDays: 30,
    }).prune();

    expect(result.deletedIds).toEqual([sid]);
    expect(toolResultRegistry.listBySession(sid)).toHaveLength(0);
    expect(toolResultRegistry.getRoundCount(sid)).toBe(0);
  });

  it('清理端口未注册时剪枝主流程仍正常完成', async () => {
    registerToolResultSessionDisposer(undefined);
    const sid = 'evict-toolresult-prune-no-port';
    storeSession(sid);

    const result = await new SessionPruner(makeStorage([sid]), {
      maxAgeDays: 30,
    }).prune();

    expect(result.deletedIds).toEqual([sid]);
  });

  it('清理端口抛错时剪枝主流程不抛出', async () => {
    registerToolResultSessionDisposer({
      clearSession: () => {
        throw new Error('tool result clear boom');
      },
    });
    const sid = 'evict-toolresult-prune-fail';
    storeSession(sid);

    const result = await new SessionPruner(makeStorage([sid]), {
      maxAgeDays: 30,
    }).prune();

    expect(result.deletedIds).toEqual([sid]);
  });
});

