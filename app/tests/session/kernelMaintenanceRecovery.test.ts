/**
 * Task 17：维护 journal 恢复执行器（dry-run / execute / report-only 边界）。
 */
import { afterEach, describe, expect, test } from 'bun:test';
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  rmSync,
  writeFileSync,
} from 'fs';
import { tmpdir } from 'os';
import { join } from 'path';
import {
  DEFAULT_SESSION_CANARY_POLICY,
  SessionCanaryPolicyStore,
} from '@modules/session/kernel/SessionCanaryPolicy';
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
  const policyPath = join(root, 'canary.json');
  mkdirSync(legacyDir, { recursive: true });
  mkdirSync(kernelDir, { recursive: true });
  return { legacyDir, kernelDir, policyPath };
}

describe('Task 17 维护 journal 恢复执行器', () => {
  test('rollback policyPending：dry-run 不写；execute 校验输出、disable policy、清 journal', async () => {
    const root = newRoot();
    const { legacyDir, kernelDir, policyPath } = setup(root);
    const sid = 's-half';
    const legacySessionDir = join(legacyDir, sid);
    mkdirSync(legacySessionDir, { recursive: true });
    const legacyFilePath = join(legacySessionDir, 'messages.jsonl');
    const legacyEventsPath = join(legacySessionDir, 'events.jsonl');
    writeFileSync(legacyFilePath, '{"id":"u1"}\n', 'utf-8');
    writeFileSync(legacyEventsPath, '{"type":"user/message"}\n', 'utf-8');
    mkdirSync(join(kernelDir, `s_${encodeURIComponent(sid)}`), {
      recursive: true,
    });
    const store = new SessionCanaryPolicyStore(policyPath);
    await store.save({
      ...DEFAULT_SESSION_CANARY_POLICY,
      mode: 'all',
      allowlist: [sid],
      switched: [sid],
    });
    const journalPath = rollbackMaintenanceJournalPath(sid, legacyFilePath);
    await writeMaintenanceJournal(journalPath, {
      version: 1,
      kind: MAINTENANCE_JOURNAL_KIND.rollback,
      phase: MAINTENANCE_JOURNAL_PHASE.policyPending,
      sessionId: sid,
      startedAt: 1,
      outputPath: legacyFilePath,
      eventsOutputPath: legacyEventsPath,
    });

    const dry = await runSessionKernelMaintenance({
      command: SESSION_KERNEL_COMMAND.recover,
      legacySessionsDir: legacyDir,
      kernelSessionsDir: kernelDir,
      policyFilePath: policyPath,
      execute: false,
    });
    expect(dry.command).toBe('recover');
    if (dry.command === 'recover') {
      expect(dry.recovery.pending).toBe(1);
      expect(dry.recovery.recovered).toBe(0);
      expect(dry.recovery.entries[0]).toMatchObject({
        sessionId: sid,
        action: 'disable-policy',
        applied: false,
      });
    }
    expect((await store.load()).disableList).toEqual([]);
    expect(existsSync(journalPath)).toBe(true);

    const run = await runSessionKernelMaintenance({
      command: SESSION_KERNEL_COMMAND.recover,
      legacySessionsDir: legacyDir,
      kernelSessionsDir: kernelDir,
      policyFilePath: policyPath,
      execute: true,
    });
    expect(run.command).toBe('recover');
    if (run.command === 'recover') {
      expect(run.recovery.recovered).toBe(1);
      expect(run.recovery.entries[0]?.applied).toBe(true);
    }
    expect((await store.load()).disableList).toContain(sid);
    expect(existsSync(journalPath)).toBe(false);
  });

  test('delete journal：目标 session 目录已不存在时 execute 清理', async () => {
    const root = newRoot();
    const { legacyDir, kernelDir, policyPath } = setup(root);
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
      policyFilePath: policyPath,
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
      policyFilePath: policyPath,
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

  test('策略文件缺失/损坏：report-only，不创建新策略文件、不中断其它报告', async () => {
    const root = newRoot();
    const { legacyDir, kernelDir } = setup(root);
    const sid = 's-policy-guard';
    const legacySessionDir = join(legacyDir, sid);
    mkdirSync(legacySessionDir, { recursive: true });
    const legacyFilePath = join(legacySessionDir, 'messages.jsonl');
    writeFileSync(legacyFilePath, '{"id":"u1"}\n', 'utf-8');
    mkdirSync(join(kernelDir, `s_${encodeURIComponent(sid)}`), {
      recursive: true,
    });
    const journalPath = rollbackMaintenanceJournalPath(sid, legacyFilePath);
    await writeMaintenanceJournal(journalPath, {
      version: 1,
      kind: MAINTENANCE_JOURNAL_KIND.rollback,
      phase: MAINTENANCE_JOURNAL_PHASE.policyPending,
      sessionId: sid,
      startedAt: 1,
      outputPath: legacyFilePath,
    });

    const missingPolicy = join(root, 'missing-policy.json');
    const missing = await runSessionKernelMaintenance({
      command: SESSION_KERNEL_COMMAND.recover,
      legacySessionsDir: legacyDir,
      kernelSessionsDir: kernelDir,
      policyFilePath: missingPolicy,
      execute: true,
    });
    expect(missing.command).toBe('recover');
    if (missing.command === 'recover') {
      expect(missing.recovery.entries[0]).toMatchObject({
        action: 'report-only',
        applied: false,
        reason: 'policy-file-missing',
      });
      expect(missing.recovery.recovered).toBe(0);
    }
    expect(existsSync(missingPolicy)).toBe(false);
    expect(existsSync(journalPath)).toBe(true);

    const corruptPolicy = join(root, 'corrupt-policy.json');
    writeFileSync(corruptPolicy, '{broken', 'utf-8');
    const corrupt = await runSessionKernelMaintenance({
      command: SESSION_KERNEL_COMMAND.recover,
      legacySessionsDir: legacyDir,
      kernelSessionsDir: kernelDir,
      policyFilePath: corruptPolicy,
      execute: true,
    });
    if (corrupt.command === 'recover') {
      expect(corrupt.recovery.entries[0]).toMatchObject({
        action: 'report-only',
        applied: false,
        reason: 'policy-file-corrupt',
      });
    }
    expect(existsSync(journalPath)).toBe(true);
  });

  test('缺失输出/未发布 journal/损坏 journal 保持 report-only，不猜测修复', async () => {
    const root = newRoot();
    const { legacyDir, kernelDir, policyPath } = setup(root);
    const sid = 's-incomplete';
    const legacyFilePath = join(legacyDir, sid, 'messages.jsonl');
    mkdirSync(join(legacyDir, sid), { recursive: true });
    // 只有 journal，旧投影输出缺失
    const journalPath = rollbackMaintenanceJournalPath(sid, legacyFilePath);
    await writeMaintenanceJournal(journalPath, {
      version: 1,
      kind: MAINTENANCE_JOURNAL_KIND.rollback,
      phase: MAINTENANCE_JOURNAL_PHASE.policyPending,
      sessionId: sid,
      startedAt: 1,
      outputPath: legacyFilePath,
    });
    const corruptDir = join(legacyDir, 's-corrupt');
    mkdirSync(corruptDir, { recursive: true });
    writeFileSync(
      join(corruptDir, '.kernel-rollback-s-corrupt.journal.json'),
      '{broken',
      'utf-8'
    );

    const run = await runSessionKernelMaintenance({
      command: SESSION_KERNEL_COMMAND.recover,
      legacySessionsDir: legacyDir,
      kernelSessionsDir: kernelDir,
      policyFilePath: policyPath,
      execute: true,
    });
    expect(run.command).toBe('recover');
    if (run.command === 'recover') {
      expect(run.recovery.recovered).toBe(0);
      expect(run.recovery.entries.every((e) => e.action === 'report-only')).toBe(
        true
      );
    }
    expect(existsSync(journalPath)).toBe(true);
    expect(
      existsSync(join(corruptDir, '.kernel-rollback-s-corrupt.journal.json'))
    ).toBe(true);
  });
});
