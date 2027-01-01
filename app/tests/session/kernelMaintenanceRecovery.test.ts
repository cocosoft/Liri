/**
 * Task 17：维护 journal 恢复执行器（#2920 双轨回滚退休后）。
 */
import { afterEach, describe, expect, test } from 'bun:test';
import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'fs';
import { tmpdir } from 'os';
import { join } from 'path';
import {
  SESSION_KERNEL_COMMAND,
  runSessionKernelMaintenance,
} from '@modules/session/kernel/SessionKernelMaintenance';
import {
  MAINTENANCE_JOURNAL_KIND,
  MAINTENANCE_JOURNAL_PHASE,
  deleteMaintenanceJournalPath,
  rollbackMaintenanceJournalPath,
  writeMaintenanceJournal,
} from '@modules/session/kernel/SessionMaintenanceJournal';

const roots: string[] = [];
function newRoot(): string {
  const dir = mkdtempSync(join(tmpdir(), 'kernel-maintenance-recovery-'));
  roots.push(dir);
  return dir;
}
afterEach(() => {
  while (roots.length > 0) {
    const dir = roots.pop()!;
    try {
      rmSync(dir, { recursive: true, force: true });
    } catch {
      // @ignore-catch — 临时目录清理失败不影响断言
    }
  }
});

function setup(root: string) {
  const legacyDir = join(root, 'legacy');
  const kernelDir = join(root, 'kernel');
  mkdirSync(legacyDir, { recursive: true });
  mkdirSync(kernelDir, { recursive: true });
  return { legacyDir, kernelDir };
}

describe('Task 17 维护 journal 恢复执行器（双轨回滚已退休）', () => {
  test('旧 rollback journal 仅报告 rollback-retired，不再写策略/旧投影也不清 journal', async () => {
    const root = newRoot();
    const { legacyDir, kernelDir } = setup(root);
    const sid = 's-half';
    const legacySessionDir = join(legacyDir, sid);
    mkdirSync(legacySessionDir, { recursive: true });
    const legacyFilePath = join(legacySessionDir, 'messages.jsonl');
    writeFileSync(legacyFilePath, '{"id":"u1"}\n', 'utf-8');
    const journalPath = rollbackMaintenanceJournalPath(sid, legacyFilePath);
    await writeMaintenanceJournal(journalPath, {
      version: 1,
      kind: MAINTENANCE_JOURNAL_KIND.rollback,
      phase: MAINTENANCE_JOURNAL_PHASE.policyPending,
      sessionId: sid,
      startedAt: 1,
      outputPath: legacyFilePath,
    });

    const dry = await runSessionKernelMaintenance({
      command: SESSION_KERNEL_COMMAND.recover,
      legacySessionsDir: legacyDir,
      kernelSessionsDir: kernelDir,
    });
    expect(dry.command).toBe('recover');
    if (dry.command === 'recover') {
      expect(dry.recovery.entries[0]).toMatchObject({
        action: 'report-only',
        applied: false,
        reason: 'rollback-retired',
      });
    }
    expect(existsSync(journalPath)).toBe(true);

    const run = await runSessionKernelMaintenance({
      command: SESSION_KERNEL_COMMAND.recover,
      legacySessionsDir: legacyDir,
      kernelSessionsDir: kernelDir,
      execute: true,
    });
    if (run.command === 'recover') {
      expect(run.recovery.entries[0]).toMatchObject({
        action: 'report-only',
        applied: false,
        reason: 'rollback-retired',
      });
      expect(run.recovery.recovered).toBe(0);
    }
    expect(existsSync(journalPath)).toBe(true);
    expect(existsSync(join(root, 'session-kernel-canary.json'))).toBe(false);
  });

  test('delete journal：目标 session 目录已不存在时 execute 清理', async () => {
    const root = newRoot();
    const { legacyDir, kernelDir } = setup(root);
    const journalPath = deleteMaintenanceJournalPath('s-gone', kernelDir);
    await writeMaintenanceJournal(journalPath, {
      version: 1,
      kind: MAINTENANCE_JOURNAL_KIND.delete,
      phase: MAINTENANCE_JOURNAL_PHASE.prepared,
      sessionId: 's-gone',
      startedAt: 1,
      outputPath: join(kernelDir, 's_s-gone'),
    });
    const dry = await runSessionKernelMaintenance({
      command: SESSION_KERNEL_COMMAND.recover,
      legacySessionsDir: legacyDir,
      kernelSessionsDir: kernelDir,
    });
    if (dry.command === 'recover') {
      expect(dry.recovery.entries[0]).toMatchObject({
        action: 'cleanup-delete-journal',
        applied: false,
      });
    }
    expect(existsSync(journalPath)).toBe(true);

    const run = await runSessionKernelMaintenance({
      command: SESSION_KERNEL_COMMAND.recover,
      legacySessionsDir: legacyDir,
      kernelSessionsDir: kernelDir,
      execute: true,
    });
    if (run.command === 'recover') {
      expect(run.recovery.entries[0]).toMatchObject({
        action: 'cleanup-delete-journal',
        applied: true,
      });
      expect(run.recovery.recovered).toBe(1);
    }
    expect(existsSync(journalPath)).toBe(false);
  });
});
