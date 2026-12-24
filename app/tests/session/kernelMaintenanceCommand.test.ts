/**
 * 阶段 P3：会话内核维护命令入口测试。
 */
import { afterEach, describe, expect, test } from 'bun:test';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'fs';
import { tmpdir } from 'os';
import { join } from 'path';
import { JsonlSessionPersistence } from '@modules/session/kernel/JsonlSessionPersistence';
import {
  DEFAULT_SESSION_CANARY_POLICY,
  SESSION_FACT_SOURCE,
  SessionCanaryPolicyStore,
} from '@modules/session/kernel/SessionCanaryPolicy';
import {
  SESSION_KERNEL_COMMAND,
  runSessionKernelMaintenance,
} from '@modules/session/kernel/SessionKernelMaintenance';

const roots: string[] = [];
function newRoot(): string {
  const dir = mkdtempSync(join(tmpdir(), 'kernel-maintenance-'));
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

const lines = [
  JSON.stringify({
    id: 'u1',
    role: 'user',
    content: 'hello',
    timestamp: 1700000000001,
  }),
  JSON.stringify({
    id: 'a1',
    role: 'assistant',
    content: 'world',
    timestamp: 1700000000002,
  }),
];

function setupLegacy() {
  const root = newRoot();
  const legacyDir = join(root, 'legacy');
  for (const id of ['s1', 's2']) {
    const dir = join(legacyDir, id);
    mkdirSync(dir, { recursive: true });
    writeFileSync(
      join(dir, 'messages.jsonl'),
      `${lines.join('\n')}\n`,
      'utf-8'
    );
  }
  return {
    root,
    legacyDir,
    kernelDir: join(root, 'kernel'),
    policyPath: join(root, 'canary.json'),
  };
}

describe('会话内核维护命令入口（P3）', () => {
  test('migrate dry-run 不写；execute 后 shadow 与 preflight 可切换', async () => {
    const { legacyDir, kernelDir, policyPath } = setupLegacy();
    const dry = await runSessionKernelMaintenance({
      command: SESSION_KERNEL_COMMAND.migrate,
      legacySessionsDir: legacyDir,
      kernelSessionsDir: kernelDir,
    });
    expect(dry.command).toBe('migrate');
    if (dry.command === 'migrate') {
      expect(dry.migration.wouldMigrate).toBe(2);
      expect(dry.migration.migrated).toBe(0);
    }
    expect(await new JsonlSessionPersistence(kernelDir).list()).toEqual([]);

    const run = await runSessionKernelMaintenance({
      command: SESSION_KERNEL_COMMAND.migrate,
      legacySessionsDir: legacyDir,
      kernelSessionsDir: kernelDir,
      execute: true,
    });
    expect(run.command).toBe('migrate');
    if (run.command === 'migrate') {
      expect(run.migration.migrated).toBe(2);
    }

    const shadow = await runSessionKernelMaintenance({
      command: SESSION_KERNEL_COMMAND.shadow,
      legacySessionsDir: legacyDir,
      kernelSessionsDir: kernelDir,
    });
    expect(shadow.command).toBe('shadow');
    if (shadow.command === 'shadow') {
      expect(shadow.shadow.total).toBe(2);
      expect(shadow.shadow.okCount).toBe(2);
      expect(shadow.shadow.mismatchCount).toBe(0);
    }

    const store = new SessionCanaryPolicyStore(policyPath);
    await store.save({ ...DEFAULT_SESSION_CANARY_POLICY, mode: 'all' });
    const preflight = await runSessionKernelMaintenance({
      command: SESSION_KERNEL_COMMAND.preflight,
      legacySessionsDir: legacyDir,
      kernelSessionsDir: kernelDir,
      policyFilePath: policyPath,
    });
    expect(preflight.command).toBe('preflight');
    if (preflight.command === 'preflight') {
      expect(preflight.preflight.canSwitch).toBe(2);
      expect(
        preflight.preflight.items.every(
          (i) => i.gate.source === SESSION_FACT_SOURCE.kernel
        )
      ).toBe(true);
    }
  });

  test('rollback：反向导出旧投影并写 disableList；缺参数拒绝', async () => {
    const { legacyDir, kernelDir, policyPath } = setupLegacy();
    await runSessionKernelMaintenance({
      command: SESSION_KERNEL_COMMAND.migrate,
      legacySessionsDir: legacyDir,
      kernelSessionsDir: kernelDir,
      execute: true,
    });
    const store = new SessionCanaryPolicyStore(policyPath);
    await store.save({
      ...DEFAULT_SESSION_CANARY_POLICY,
      mode: 'all',
      allowlist: ['s1'],
    });
    // 破坏旧投影，验证 rollback 会由内核事件反向导出覆盖
    writeFileSync(
      join(legacyDir, 's1', 'messages.jsonl'),
      `${lines[0]}\n`,
      'utf-8'
    );

    const r = await runSessionKernelMaintenance({
      command: SESSION_KERNEL_COMMAND.rollback,
      legacySessionsDir: legacyDir,
      kernelSessionsDir: kernelDir,
      policyFilePath: policyPath,
      sessionId: 's1',
    });
    expect(r.command).toBe('rollback');
    if (r.command === 'rollback') {
      expect(r.rollback.exportedMessages).toBe(2);
      expect(r.rollback.disableList).toContain('s1');
      expect(r.rollback.backupPath).toBeDefined();
    }
    const exported = await Bun.file(
      join(legacyDir, 's1', 'messages.jsonl')
    ).text();
    expect(exported).toContain('"id":"u1"');
    expect(exported).toContain('"id":"a1"');
    expect((await store.load()).disableList).toContain('s1');

    await expect(
      runSessionKernelMaintenance({
        command: SESSION_KERNEL_COMMAND.rollback,
        legacySessionsDir: legacyDir,
        kernelSessionsDir: kernelDir,
        policyFilePath: policyPath,
      })
    ).rejects.toThrow();
    await expect(
      runSessionKernelMaintenance({
        command: SESSION_KERNEL_COMMAND.rollback,
        legacySessionsDir: legacyDir,
        kernelSessionsDir: kernelDir,
        sessionId: 's1',
      })
    ).rejects.toThrow();
  });

  test('status：只读健康/soak 快照汇总代数、事件/消息数与策略状态', async () => {
    const { legacyDir, kernelDir, policyPath } = setupLegacy();
    await runSessionKernelMaintenance({
      command: SESSION_KERNEL_COMMAND.migrate,
      legacySessionsDir: legacyDir,
      kernelSessionsDir: kernelDir,
      execute: true,
    });
    const store = new SessionCanaryPolicyStore(policyPath);
    await store.save({
      ...DEFAULT_SESSION_CANARY_POLICY,
      mode: 'allowlist',
      allowlist: ['s1'],
      switched: ['s1', 's-missing'],
      disableList: ['s2'],
    });
    const report = await runSessionKernelMaintenance({
      command: SESSION_KERNEL_COMMAND.status,
      legacySessionsDir: legacyDir,
      kernelSessionsDir: kernelDir,
      policyFilePath: policyPath,
    });
    expect(report.command).toBe('status');
    if (report.command === 'status') {
      expect(report.status.totalSessions).toBe(2);
      expect(report.status.readableSessions).toBe(2);
      expect(report.status.unreadableSessions).toBe(0);
      expect(report.status.totalEvents).toBeGreaterThan(0);
      expect(report.status.totalMessages).toBe(4);
      expect(report.status.generations['1']).toBe(2);
      expect(report.status.policy?.mode).toBe('allowlist');
      expect(report.status.missingSwitchedSessions).toEqual(['s-missing']);
      expect(report.status.disabledKernelSessions).toEqual(['s2']);
      expect(
        report.status.sessions.every((s) => s.readable && s.seqContiguous)
      ).toBe(true);
    }
  });

  test('preflight 未给策略文件 ⇒ 默认 off 不切换', async () => {
    const { legacyDir, kernelDir } = setupLegacy();
    const report = await runSessionKernelMaintenance({
      command: SESSION_KERNEL_COMMAND.preflight,
      legacySessionsDir: legacyDir,
      kernelSessionsDir: kernelDir,
    });
    expect(report.command).toBe('preflight');
    if (report.command === 'preflight') {
      expect(report.preflight.total).toBe(2);
      expect(report.preflight.canSwitch).toBe(0);
      expect(report.preflight.needsMigration).toBe(2);
    }
  });
});
