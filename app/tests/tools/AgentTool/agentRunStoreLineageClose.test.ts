/**
 * AgentRunStore 重跑血缘清理与已关闭边过滤回归（issue #2594 / #2595）。
 */
import { afterEach, describe, expect, test } from 'bun:test';
import { randomUUID } from 'node:crypto';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { unlinkSync } from 'node:fs';
import { AgentRunStore } from '@openliri/tool-agent/AgentTool/AgentRunStore';

const stores: AgentRunStore[] = [];
const paths: string[] = [];

function makeStore(): AgentRunStore {
  const path = join(tmpdir(), `agent-lineage-${randomUUID().slice(0, 8)}.db`);
  paths.push(path);
  const store = new AgentRunStore(path);
  stores.push(store);
  return store;
}

afterEach(() => {
  while (stores.length > 0) stores.pop()!.close();
  while (paths.length > 0) {
    try {
      unlinkSync(paths.pop()!);
    } catch {
      // 清理失败不影响断言
    }
  }
});

describe('AgentRunStore 血缘清理/边过滤（issue #2594 / #2595）', () => {
  test('已关闭子边不再出现在 listDescendants（listChildren 保留历史层级）', async () => {
    const store = makeStore();
    await store.startRun({
      toolCallId: 'parent',
      agentId: 'parent',
      name: 'P',
      agentType: 'general',
      status: 'running',
      startedAt: 1,
    });
    await store.startRun({
      toolCallId: 'child',
      agentId: 'child',
      name: 'C',
      agentType: 'general',
      status: 'running',
      startedAt: 2,
      parentAgentId: 'parent',
    });
    expect(
      (await store.listChildren('parent')).map((r) => r.toolCallId)
    ).toEqual(['child']);
    await store.closeEdge('child');
    expect(
      (await store.listChildren('parent')).map((r) => r.toolCallId)
    ).toEqual(['child']);
    expect(await store.listDescendants('parent')).toEqual([]);
  });

  test('startRun 重跑同 id 清空旧 parent/path/descriptorSource', async () => {
    const store = makeStore();
    await store.startRun({
      toolCallId: 'parent',
      agentId: 'parent',
      name: 'P',
      agentType: 'general',
      status: 'running',
      startedAt: 1,
    });
    await store.startRun({
      toolCallId: 'tc-rerun',
      agentId: 'a1',
      name: 'A',
      agentType: 'general',
      status: 'running',
      startedAt: 2,
      parentAgentId: 'parent',
      descriptorSource: 'db',
    });
    const child = await store.getRun('tc-rerun');
    expect(child?.parentAgentId).toBe('parent');
    expect(child?.agentPath).toBe('parent/tc-rerun');
    expect(child?.depth).toBe(1);
    expect(child?.descriptorSource).toBe('db');

    await store.startRun({
      toolCallId: 'tc-rerun',
      agentId: 'a1',
      name: 'A',
      agentType: 'general',
      status: 'running',
      startedAt: 5,
    });
    const root = await store.getRun('tc-rerun');
    expect(root?.parentAgentId).toBeUndefined();
    expect(root?.agentPath).toBe('tc-rerun');
    expect(root?.depth).toBe(0);
    expect(root?.descriptorSource).toBeUndefined();
  });
});
