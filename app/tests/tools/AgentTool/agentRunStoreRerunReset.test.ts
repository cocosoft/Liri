/**
 * AgentRunStore 同 tool_call_id 重跑清理回归（issue #741）。
 */
import { afterEach, describe, expect, test } from 'bun:test';
import { randomUUID } from 'crypto';
import { tmpdir } from 'os';
import { join } from 'path';
import { unlinkSync } from 'fs';
import { AgentRunStore } from '@openliri/tool-agent/AgentTool/AgentRunStore';

const stores: AgentRunStore[] = [];
const paths: string[] = [];

function makeStore(): AgentRunStore {
  const path = join(tmpdir(), `agent-rerun-${randomUUID().slice(0, 8)}.db`);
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
      // @ignore-catch — 清理临时文件失败不影响断言
    }
  }
});

describe('AgentRunStore 重跑同 tool_call_id（issue #741）', () => {
  test('startRun 重跑重置 started_at 并清空上次的 error/outputSummary/attribution', async () => {
    const store = makeStore();
    await store.startRun({
      toolCallId: 'tc-rerun',
      agentId: 'a1',
      name: 'A',
      agentType: 'general',
      status: 'running',
      startedAt: 1000,
    });
    await store.settleRun('tc-rerun', 'failed', {
      outputSummary: 'old out',
      error: 'old boom',
      endedAt: 2000,
    });

    await store.startRun({
      toolCallId: 'tc-rerun',
      agentId: 'a1',
      name: 'A',
      agentType: 'general',
      status: 'running',
      startedAt: 5000,
    });

    const row = await store.getRun('tc-rerun');
    expect(row?.startedAt).toBe(5000);
    expect(row?.endedAt).toBeUndefined();
    expect(row?.error).toBeUndefined();
    expect(row?.outputSummary).toBeUndefined();
    expect(row?.attribution).toBeUndefined();

    await store.settleRun('tc-rerun', 'completed', { endedAt: 6000 });
    const completed = await store.getRun('tc-rerun');
    expect(completed?.status).toBe('completed');
    expect(completed?.error).toBeUndefined();
    expect(completed?.endedAt).toBe(6000);
  });
});
