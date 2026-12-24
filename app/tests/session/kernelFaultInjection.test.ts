/**
 * T11：故障指标聚合健康门禁与维护 doctor 只读入口。
 */
import { afterEach, describe, expect, test } from 'bun:test';
import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'fs';
import { tmpdir } from 'os';
import { join } from 'path';
import {
  KERNEL_HEALTH_LEVEL,
  KERNEL_METRIC,
  evaluateKernelHealth,
  kernelMetrics,
} from '@modules/session/kernel/SessionKernelMetrics';
import {
  SESSION_KERNEL_COMMAND,
  runSessionKernelMaintenance,
} from '@modules/session/kernel/SessionKernelMaintenance';
import { JsonlSessionPersistence } from '@modules/session/kernel/JsonlSessionPersistence';
import { SessionHandlePool } from '@modules/session/kernel/SessionHandlePool';
import { snapshotPathForSession } from '@modules/session/kernel/SessionProjectionSnapshot';

const roots: string[] = [];
function newRoot(): string {
  const dir = mkdtempSync(join(tmpdir(), 'kernel-fault-injection-'));
  roots.push(dir);
  return dir;
}
afterEach(() => {
  kernelMetrics.reset();
  while (roots.length > 0) {
    const dir = roots.pop()!;
    try {
      rmSync(dir, { recursive: true, force: true });
    } catch {
      // @ignore-catch — 临时目录清理失败不影响断言
    }
  }
});

describe('T11 故障指标与 doctor', () => {
  test('健康等级：事实源/写失败 fail；派生缓存/策略降级/压缩失败 warn', () => {
    kernelMetrics.reset();
    expect(evaluateKernelHealth(kernelMetrics.snapshot()).level).toBe(
      KERNEL_HEALTH_LEVEL.ok
    );
    for (const key of [
      KERNEL_METRIC.writerPoisoned,
      KERNEL_METRIC.ownershipLost,
      KERNEL_METRIC.policyCorrupt,
    ] as const) {
      const snap = { ...kernelMetrics.snapshot(), [key]: 1 };
      expect(evaluateKernelHealth(snap).level).toBe(KERNEL_HEALTH_LEVEL.fail);
    }
    for (const key of [
      KERNEL_METRIC.policyDegraded,
      KERNEL_METRIC.snapshotWriteFailed,
      KERNEL_METRIC.snapshotCorruptDiscarded,
      KERNEL_METRIC.compressionFailures,
    ] as const) {
      const snap = { ...kernelMetrics.snapshot(), [key]: 1 };
      expect(evaluateKernelHealth(snap).level).toBe(KERNEL_HEALTH_LEVEL.warn);
    }
  });

  test('维护 doctor：只读返回健康报告，不修改内核目录', async () => {
    const root = newRoot();
    const kernelDir = join(root, 'kernel');
    const legacyDir = join(root, 'legacy');
    const result = await runSessionKernelMaintenance({
      command: SESSION_KERNEL_COMMAND.doctor,
      legacySessionsDir: legacyDir,
      kernelSessionsDir: kernelDir,
    });
    expect(result.command).toBe('doctor');
    if (result.command === 'doctor') {
      expect(result.health.metrics).toBeDefined();
      expect(Array.isArray(result.health.sessions)).toBe(true);
      expect(result.health.derivedCache.snapshotFiles).toBe(0);
    }
  });

  test('soak 只读门禁：健康时 ok；事实源失败指标触发阻断', async () => {
    const root = newRoot();
    const baseOptions = {
      command: SESSION_KERNEL_COMMAND.soak,
      legacySessionsDir: join(root, 'legacy'),
      kernelSessionsDir: join(root, 'kernel'),
    };
    const okResult = await runSessionKernelMaintenance(baseOptions);
    expect(okResult.command).toBe('soak');
    if (okResult.command === 'soak') {
      expect(okResult.soak.ok).toBe(true);
      expect(okResult.soak.failures).toEqual([]);
    }
    kernelMetrics.inc(KERNEL_METRIC.writerPoisoned);
    const badResult = await runSessionKernelMaintenance(baseOptions);
    expect(badResult.command).toBe('soak');
    if (badResult.command === 'soak') {
      expect(badResult.soak.ok).toBe(false);
      expect(badResult.soak.failures).toContain(KERNEL_METRIC.writerPoisoned);
    }
  });

  test('句柄池 releaseIdleHandles：首个 close 失败后仍继续释放其它空闲句柄', async () => {
    const closedIds: string[] = [];
    const fakePort = {
      openForWrite: async (sessionId: string) => ({
        sessionId,
        generation: 1,
        append: async () => ({ ok: true as const, seq: 1 }),
        flush: async () => {},
        close: async () => {
          closedIds.push(sessionId);
          if (sessionId === 's-a') throw new Error('close-a-failed');
        },
      }),
      openReadOnly: async () => {
        throw new Error('not used');
      },
      delete: async () => {},
      list: async () => [],
    };
    const pool = new SessionHandlePool(fakePort as never);
    await pool.append('s-a', {
      type: 'turn/start',
      time: 1,
      data: { turn: 1 },
      schemaVersion: 1,
    });
    await pool.append('s-b', {
      type: 'turn/start',
      time: 1,
      data: { turn: 1 },
      schemaVersion: 1,
    });
    await expect(pool.releaseIdleHandles(0)).rejects.toThrow('close-a-failed');
    expect(closedIds).toContain('s-a');
    expect(closedIds).toContain('s-b');
    expect(pool.openSessionCount).toBe(0);
  });

  test('soak 可合并运行中服务的 health/report 指标快照', async () => {
    const root = newRoot();
    const healthPath = join(root, 'health-report.json');
    writeFileSync(
      healthPath,
      JSON.stringify({
        sessionKernel: {
          status: 'error',
          metrics: { writerPoisoned: 1 },
        },
      }),
      'utf-8'
    );
    kernelMetrics.reset();
    const result = await runSessionKernelMaintenance({
      command: SESSION_KERNEL_COMMAND.soak,
      legacySessionsDir: join(root, 'legacy'),
      kernelSessionsDir: join(root, 'kernel'),
      runtimeHealthFilePath: healthPath,
    });
    expect(result.command).toBe('soak');
    if (result.command === 'soak') {
      expect(result.soak.ok).toBe(false);
      expect(result.soak.failures).toContain(KERNEL_METRIC.writerPoisoned);
      expect(result.soak.health.metrics.writerPoisoned).toBeGreaterThanOrEqual(
        1
      );
    }
  });

  test('doctor/soak 能发现 list 跳过的损坏 format 会话', async () => {
    const root = newRoot();
    const kernelDir = join(root, 'kernel');
    const badDir = join(kernelDir, 's_s-bad-format');
    mkdirSync(badDir, { recursive: true });
    writeFileSync(join(badDir, 'format.json'), '{broken', 'utf-8');
    const doctor = await runSessionKernelMaintenance({
      command: SESSION_KERNEL_COMMAND.doctor,
      legacySessionsDir: join(root, 'legacy'),
      kernelSessionsDir: kernelDir,
    });
    expect(doctor.command).toBe('doctor');
    if (doctor.command === 'doctor') {
      expect(doctor.health.totalSessions).toBe(1);
      expect(doctor.health.unreadableSessions).toBe(1);
    }
    const soak = await runSessionKernelMaintenance({
      command: SESSION_KERNEL_COMMAND.soak,
      legacySessionsDir: join(root, 'legacy'),
      kernelSessionsDir: kernelDir,
    });
    expect(soak.command).toBe('soak');
    if (soak.command === 'soak') {
      expect(soak.soak.ok).toBe(false);
      expect(soak.soak.failures).toContain('unreadableSessions');
    }
  });

  test('delete journal：删除成功清理 journal；遗留 journal 可见并被 soak 阻断', async () => {
    const root = newRoot();
    const kernelDir = join(root, 'kernel');
    const port = new JsonlSessionPersistence(kernelDir);
    const writer = await port.openForWrite('s-del');
    await writer.close();
    const {
      MAINTENANCE_JOURNAL_KIND,
      MAINTENANCE_JOURNAL_PHASE,
      deleteMaintenanceJournalPath,
      writeMaintenanceJournal,
    } = await import('@modules/session/kernel/SessionMaintenanceJournal');
    const journalPath = deleteMaintenanceJournalPath('s-del', kernelDir);
    await port.delete('s-del');
    expect(existsSync(journalPath)).toBe(false);

    await writeMaintenanceJournal(journalPath, {
      version: 1,
      kind: MAINTENANCE_JOURNAL_KIND.delete,
      phase: MAINTENANCE_JOURNAL_PHASE.prepared,
      sessionId: 's-del',
      startedAt: 1,
    });
    const doctor = await runSessionKernelMaintenance({
      command: SESSION_KERNEL_COMMAND.doctor,
      legacySessionsDir: join(root, 'legacy'),
      kernelSessionsDir: kernelDir,
    });
    expect(doctor.command).toBe('doctor');
    if (doctor.command === 'doctor') {
      expect(
        doctor.health.pendingMaintenance.pending.some(
          (entry) => entry.sessionId === 's-del'
        )
      ).toBe(true);
    }
    const soak = await runSessionKernelMaintenance({
      command: SESSION_KERNEL_COMMAND.soak,
      legacySessionsDir: join(root, 'legacy'),
      kernelSessionsDir: kernelDir,
    });
    expect(soak.command).toBe('soak');
    if (soak.command === 'soak') {
      expect(soak.soak.ok).toBe(false);
      expect(soak.soak.failures).toContain('pendingMaintenance');
    }
  });

  test('doctor/soak 能发现遗留的维护 journal（半成品回退不可见问题）', async () => {
    const root = newRoot();
    const legacyDir = join(root, 'legacy');
    const legacyFilePath = join(legacyDir, 's-half', 'messages.jsonl');
    mkdirSync(join(legacyDir, 's-half'), { recursive: true });
    const {
      MAINTENANCE_JOURNAL_KIND,
      MAINTENANCE_JOURNAL_PHASE,
      rollbackMaintenanceJournalPath,
      writeMaintenanceJournal,
    } = await import('@modules/session/kernel/SessionMaintenanceJournal');
    await writeMaintenanceJournal(
      rollbackMaintenanceJournalPath('s-half', legacyFilePath),
      {
        version: 1,
        kind: MAINTENANCE_JOURNAL_KIND.rollback,
        phase: MAINTENANCE_JOURNAL_PHASE.prepared,
        sessionId: 's-half',
        startedAt: 1,
      }
    );
    const doctor = await runSessionKernelMaintenance({
      command: SESSION_KERNEL_COMMAND.doctor,
      legacySessionsDir: legacyDir,
      kernelSessionsDir: join(root, 'kernel'),
    });
    expect(doctor.command).toBe('doctor');
    if (doctor.command === 'doctor') {
      expect(doctor.health.pendingMaintenance.pending.length).toBe(1);
      expect(doctor.health.pendingMaintenance.pending[0]?.sessionId).toBe(
        's-half'
      );
    }
    const soak = await runSessionKernelMaintenance({
      command: SESSION_KERNEL_COMMAND.soak,
      legacySessionsDir: legacyDir,
      kernelSessionsDir: join(root, 'kernel'),
    });
    expect(soak.command).toBe('soak');
    if (soak.command === 'soak') {
      expect(soak.soak.ok).toBe(false);
      expect(soak.soak.failures).toContain('pendingMaintenance');
    }
  });

  test('doctor 区分事实源与派生缓存：损坏投影快照单独统计，不影响会话可读性', async () => {
    const root = newRoot();
    const kernelDir = join(root, 'kernel');
    const port = new JsonlSessionPersistence(kernelDir);
    const writer = await port.openForWrite('s-doctor');
    await writer.append({
      type: 'turn/start',
      time: 1,
      data: { turn: 1 },
      schemaVersion: 1,
    });
    await writer.close();
    const snapPath = snapshotPathForSession(kernelDir, 's-doctor');
    mkdirSync(join(kernelDir, 's_s-doctor'), { recursive: true });
    writeFileSync(
      snapPath,
      JSON.stringify({
        version: 1,
        sessionId: 's-doctor',
        formatGeneration: 1,
        lastSeq: 1,
        sizeBytes: 0,
        eventCount: 1,
        checksum: 'deadbeef',
        snapshot: { summary: {}, surface: {} },
      }),
      'utf-8'
    );
    const result = await runSessionKernelMaintenance({
      command: SESSION_KERNEL_COMMAND.doctor,
      legacySessionsDir: join(root, 'legacy'),
      kernelSessionsDir: kernelDir,
    });
    expect(result.command).toBe('doctor');
    if (result.command === 'doctor') {
      expect(result.health.readableSessions).toBe(1);
      expect(result.health.derivedCache.snapshotFiles).toBe(1);
      expect(result.health.derivedCache.corruptedSnapshotSessions).toEqual([
        's-doctor',
      ]);
    }
  });
});
