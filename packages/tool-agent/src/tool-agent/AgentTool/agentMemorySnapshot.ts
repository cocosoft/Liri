/**
 * Agent Memory Snapshot
 * 对标CC agentMemorySnapshot.ts
 * Agent工具内存快照管理，支持序列化/反序列化
 */

import type {
  AgentToolMemory,
  AgentMemorySnapshot as SnapshotData,
} from './agentMemory';
// C1（2026-10-09）：快照 id 熵源改用 crypto
import { randomIdSuffix } from '@openliri/infra/utils/common';

export interface SnapshotMeta {
  id: string;
  label: string;
  timestamp: number;
  recordCount: number;
  version: number;
}

export interface SerializedSnapshot {
  meta: SnapshotMeta;
  data: SnapshotData;
}

export class SnapshotManager {
  private snapshots: Map<string, SerializedSnapshot> = new Map();
  private version: number = 1;

  takeSnapshot(memory: AgentToolMemory, label: string): SerializedSnapshot {
    const id = `snap_${Date.now()}_${randomIdSuffix(6)}`;
    const data = memory.toSnapshot();

    const snapshot: SerializedSnapshot = {
      meta: {
        id,
        label,
        timestamp: Date.now(),
        recordCount: data.records.length,
        version: this.version,
      },
      data,
    };

    // #2386：内部存储与返回均为深拷贝，外部修改不污染已保存快照
    this.snapshots.set(id, structuredClone(snapshot));
    return structuredClone(snapshot);
  }

  restoreSnapshot(memory: AgentToolMemory, snapshotId: string): boolean {
    const snapshot = this.snapshots.get(snapshotId);
    if (!snapshot) return false;

    memory.fromSnapshot(structuredClone(snapshot.data));
    return true;
  }

  listSnapshots(): SnapshotMeta[] {
    return Array.from(this.snapshots.values())
      .map((s) => structuredClone(s.meta))
      .sort((a, b) => b.timestamp - a.timestamp);
  }

  getSnapshot(id: string): SerializedSnapshot | null {
    const snapshot = this.snapshots.get(id);
    return snapshot ? structuredClone(snapshot) : null;
  }

  deleteSnapshot(id: string): boolean {
    return this.snapshots.delete(id);
  }

  pruneOlderThan(ageMs: number): number {
    const cutoff = Date.now() - ageMs;
    let count = 0;

    for (const [id, snap] of this.snapshots) {
      if (snap.meta.timestamp < cutoff) {
        this.snapshots.delete(id);
        count++;
      }
    }

    return count;
  }

  clear(): void {
    this.snapshots.clear();
  }

  exportToJson(snapshotId: string): string | null {
    const snapshot = this.snapshots.get(snapshotId);
    if (!snapshot) return null;

    return JSON.stringify(snapshot, null, 2);
  }

  importFromJson(json: string): boolean {
    try {
      const parsed = JSON.parse(json) as unknown;
      if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
        return false;
      }
      const obj = parsed as Partial<SerializedSnapshot>;
      const meta = obj.meta;
      const data = obj.data;
      if (
        !meta ||
        typeof meta !== 'object' ||
        typeof meta.id !== 'string' ||
        meta.id.trim().length === 0 ||
        typeof meta.label !== 'string' ||
        typeof meta.timestamp !== 'number' ||
        !Number.isFinite(meta.timestamp) ||
        typeof meta.version !== 'number' ||
        !Number.isFinite(meta.version) ||
        typeof meta.recordCount !== 'number' ||
        !Number.isFinite(meta.recordCount)
      ) {
        return false;
      }
      if (
        !data ||
        typeof data !== 'object' ||
        !Array.isArray(data.records) ||
        !data.config ||
        typeof data.config !== 'object' ||
        typeof data.timestamp !== 'number' ||
        !Number.isFinite(data.timestamp)
      ) {
        return false;
      }
      for (const record of data.records) {
        if (!record || typeof record !== 'object' || Array.isArray(record)) {
          return false;
        }
        if (
          typeof record.id !== 'string' ||
          typeof record.agentName !== 'string' ||
          typeof record.taskDescription !== 'string' ||
          typeof record.startedAt !== 'number' ||
          !Number.isFinite(record.startedAt) ||
          typeof record.success !== 'boolean'
        ) {
          return false;
        }
      }
      // issue #2253：冲突 id 拒绝静默覆盖；通过校验后深拷贝保存
      if (this.snapshots.has(meta.id)) return false;
      this.snapshots.set(meta.id, structuredClone(obj as SerializedSnapshot));
      return true;
    } catch {
      return false;
    }
  }

  compareSnapshots(
    idA: string,
    idB: string
  ): {
    added: number;
    removed: number;
    changed: number;
  } {
    const snapA = this.snapshots.get(idA);
    const snapB = this.snapshots.get(idB);

    if (!snapA || !snapB) {
      return { added: 0, removed: 0, changed: 0 };
    }

    const idsA = new Set(snapA.data.records.map((r) => r.id));
    const idsB = new Set(snapB.data.records.map((r) => r.id));

    const added = [...idsB].filter((id) => !idsA.has(id)).length;
    const removed = [...idsA].filter((id) => !idsB.has(id)).length;
    const changed = [...idsA].filter(
      (id) =>
        idsB.has(id) &&
        JSON.stringify(snapA.data.records.find((r) => r.id === id)) !==
          JSON.stringify(snapB.data.records.find((r) => r.id === id))
    ).length;

    return { added, removed, changed };
  }
}
