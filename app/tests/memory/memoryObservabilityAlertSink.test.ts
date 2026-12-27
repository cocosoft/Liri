/**
 * GitHub #451：可观测告警外部 sink 通知接线（维护期 dispatch）。
 */
import { afterEach, describe, expect, it } from 'bun:test';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  dispatchMemoryObservabilityAlerts,
  type MemoryObservabilityAlert,
  type MemoryObservabilitySnapshot,
} from '@openliri/infra/memory/MemoryObservability';
import { MemoryManagerImpl } from '@openliri/infra/memory/MemoryManager';
import { createMemoryMetadata } from '@openliri/infra/memory/types/MemoryMetadata';

const dirs: string[] = [];

function snapshot(
  rejectedSecrets: number
): MemoryObservabilitySnapshot {
  return {
    reads: { total: 0, hits: 0, misses: 0 },
    writes: {
      attempted: rejectedSecrets,
      succeeded: 0,
      rejectedSecrets,
      rejectedDuplicates: 0,
    },
    searches: { total: 0, withResults: 0, empty: 0 },
    access: { recorded: 0 },
  };
}

afterEach(() => {
  while (dirs.length > 0) {
    try {
      rmSync(dirs.pop()!, { recursive: true, force: true });
    } catch {
      /* ignore */
    }
  }
});

describe('可观测告警 sink（#451）', () => {
  it('维护期将 SECRET_REJECTIONS 告警传给 sink；sink 抛错不冒泡', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'memory-alert-sink-'));
    dirs.push(dir);
    const manager = new MemoryManagerImpl(dir);
    await expect(
      manager.createMemory({
        content: 'key sk-proj-abcdefghijklmnopqrstuvwxyz123456',
        metadata: createMemoryMetadata({ name: 'bad', type: 'user_fact' }),
      })
    ).rejects.toThrow();

    const received: MemoryObservabilityAlert[][] = [];
    manager.setMemoryObservabilityAlertSink(async (alerts, snap) => {
      received.push(alerts);
      expect(snap.writes.rejectedSecrets).toBe(1);
    });
    await manager.runMaintenancePass();

    expect(received).toHaveLength(1);
    expect(received[0].map((a) => a.code)).toContain('SECRET_REJECTIONS');

    manager.setMemoryObservabilityAlertSink(async () => {
      throw new Error('sink down');
    });
    await expect(manager.runMaintenancePass()).resolves.toBeDefined();
  });

  it('dispatch 无告警不调用 sink；有 sink 时优先于日志', async () => {
    let calls = 0;
    const alerts: MemoryObservabilityAlert[] = [
      { code: 'SECRET_REJECTIONS', severity: 'critical', message: 'x' },
    ];
    await dispatchMemoryObservabilityAlerts([], snapshot(0), () => {
      calls += 1;
    });
    expect(calls).toBe(0);
    await dispatchMemoryObservabilityAlerts(alerts, snapshot(1), () => {
      calls += 1;
    });
    expect(calls).toBe(1);
  });
});
