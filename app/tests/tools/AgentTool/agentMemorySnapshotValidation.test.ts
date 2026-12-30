/**
 * Agent 内存快照深拷贝与导入校验回归（issue #2252 / #2253）。
 */
import { describe, expect, test } from 'bun:test';
import { AgentToolMemory } from '@openliri/tool-agent/AgentTool/agentMemory';
import { SnapshotManager } from '@openliri/tool-agent/AgentTool/agentMemorySnapshot';

function record() {
  return {
    id: 'r1',
    agentName: 'alpha',
    taskDescription: 'task',
    startedAt: 1000,
    success: true,
    summary: 'old',
  };
}

describe('AgentToolMemory 快照深拷贝（issue #2252）', () => {
  test('快照后更新 live memory 不污染已保存快照，恢复可回滚', () => {
    const memory = new AgentToolMemory();
    memory.add(record());
    const manager = new SnapshotManager();
    const snap = manager.takeSnapshot(memory, 'base');
    const snapRecord = snap.data.records[0]!;

    memory.update('r1', { summary: 'changed', success: false });
    expect(snapRecord.summary).toBe('old');
    expect(snapRecord.success).toBe(true);
    expect(manager.getSnapshot(snap.meta.id)?.data.records[0]?.summary).toBe(
      'old'
    );

    expect(manager.restoreSnapshot(memory, snap.meta.id)).toBe(true);
    expect(memory.get('r1')?.summary).toBe('old');
    expect(memory.get('r1')?.success).toBe(true);
  });
});

describe('SnapshotManager.importFromJson 校验（issue #2253）', () => {
  test('拒绝非数组 records/缺字段/冲突 id，合法 JSON 可导入', () => {
    const memory = new AgentToolMemory();
    memory.add(record());
    const manager = new SnapshotManager();
    const snap = manager.takeSnapshot(memory, 'ok');
    const json = manager.exportToJson(snap.meta.id)!;

    const manager2 = new SnapshotManager();
    expect(manager2.importFromJson(json)).toBe(true);
    expect(manager2.importFromJson(json)).toBe(false); // 冲突 id 不覆盖

    const base = JSON.parse(json) as Record<string, unknown>;
    const badRecords = [
      { ...base, data: { ...(base.data as object), records: {} } },
      {
        ...base,
        meta: { ...(base.meta as object), id: 'x' },
        data: { ...(base.data as object), records: 'abc' },
      },
      {
        ...base,
        meta: { ...(base.meta as object), id: 'y' },
        data: { ...(base.data as object), records: [{ id: 'bad' }] },
      },
      { meta: { id: 'z' }, data: { records: [] } },
    ];
    for (const bad of badRecords) {
      expect(manager2.importFromJson(JSON.stringify(bad))).toBe(false);
    }
  });
});
