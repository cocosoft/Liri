/**
 * AgentRunStore 父子关系持久化（Phase 2 Task 2-2）：
 * parent/agent_path/depth/edge_status 落盘、后代 BFS 查询、终态/closeEdge 关闭边。
 */
import { describe, test, expect, afterEach } from 'bun:test';
import { randomUUID } from 'crypto';
import { tmpdir } from 'os';
import { join } from 'path';
import { unlinkSync } from 'fs';
import {
  AgentRunStore,
  AGENT_RUNS_SCHEMA_VERSION,
} from '@openliri/tool-agent/AgentTool/AgentRunStore';

const dbPaths: string[] = [];
const stores: AgentRunStore[] = [];

function makeStore(): AgentRunStore {
  const path = join(tmpdir(), `agent-edges-${randomUUID().slice(0, 8)}.db`);
  dbPaths.push(path);
  const store = new AgentRunStore(path);
  stores.push(store);
  return store;
}

afterEach(() => {
  while (stores.length > 0) stores.pop()!.close();
  while (dbPaths.length > 0) {
    try {
      unlinkSync(dbPaths.pop()!);
    } catch {
      // @ignore-catch — 清理临时文件失败不影响断言
    }
  }
});

async function start(
  store: AgentRunStore,
  toolCallId: string,
  parentAgentId?: string
): Promise<void> {
  await store.startRun({
    toolCallId,
    agentId: toolCallId,
    name: toolCallId,
    agentType: 'general',
    status: 'running',
    ...(parentAgentId ? { parentAgentId } : {}),
  });
}

describe('AgentRunStore 父子边（v4）', () => {
  test('schema_version=4；根节点 path/depth 与父子派生正确', async () => {
    expect(AGENT_RUNS_SCHEMA_VERSION).toBe(4);
    const store = makeStore();
    await store.init();
    await start(store, 'root');
    await start(store, 'child-a', 'root');
    await start(store, 'child-b', 'root');
    await start(store, 'grand', 'child-a');

    expect((await store.getRun('root'))?.agentPath).toBe('root');
    expect((await store.getRun('root'))?.depth).toBe(0);
    expect((await store.getRun('child-a'))?.agentPath).toBe('root/child-a');
    expect((await store.getRun('child-a'))?.depth).toBe(1);
    expect((await store.getRun('grand'))?.agentPath).toBe('root/child-a/grand');
    expect((await store.getRun('grand'))?.depth).toBe(2);
    expect((await store.getRun('grand'))?.edgeStatus).toBe('open');

    expect((await store.listChildren('root')).map((r) => r.toolCallId)).toEqual(
      ['child-a', 'child-b']
    );
    expect(
      (await store.listDescendants('root')).map((r) => r.toolCallId)
    ).toEqual(['child-a', 'child-b', 'grand']);
  });

  test('终态 settlement 自动关闭边；closeEdge 幂等', async () => {
    const store = makeStore();
    await start(store, 'root');
    await start(store, 'child', 'root');
    expect(await store.closeEdge('child')).toBe(true);
    expect(await store.closeEdge('child')).toBe(false);
    expect((await store.getRun('child'))?.edgeStatus).toBe('closed');

    await start(store, 'child2', 'root');
    expect(await store.settleRun('child2', 'completed')).toBe(true);
    expect((await store.getRun('child2'))?.edgeStatus).toBe('closed');
  });
});
