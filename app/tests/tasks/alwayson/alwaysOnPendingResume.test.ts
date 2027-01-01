/**
 * O1-2：AlwaysOn pending 重启自动恢复（具体业务恢复器）
 */
import { afterAll, beforeAll, describe, expect, it } from 'bun:test';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { AlwaysOnManager } from '../../../src/tasks/alwayson/AlwaysOnManager';
import {
  closeTicketAssignmentStore,
  listPendingAssignments,
  listTicketAssignments,
  upsertTicketAssignment,
} from '../../../src/tasks/ticketAssignmentStore';
import {
  recoverOrphanPendingAssignments,
  resetPendingAssignmentResumersForTest,
} from '../../../src/tasks/ticketAssignmentRecovery';
import {
  ensureAlwaysOnPendingResumerRegistered,
  resumePendingAlwaysOnAssignments,
} from '../../../src/entrypoints/alwaysOnSupport';

const ROOT = mkdtempSync(join(tmpdir(), 'alwayson-pending-resume-'));
const PREVIOUS_DATA_DIR = process.env.LIRI_DATA_DIR;
let projectDir: string;

beforeAll(() => {
  process.env.LIRI_DATA_DIR = join(ROOT, 'data');
  process.env.FEATURE_ALWAYSON = 'true';
  projectDir = join(ROOT, 'project');
  closeTicketAssignmentStore();
  // 确保目录存在（Gate 的 project_missing 检查）
  // mkdirSync via dynamic import avoided? use fs
});

afterAll(async () => {
  closeTicketAssignmentStore();
  if (PREVIOUS_DATA_DIR === undefined) delete process.env.LIRI_DATA_DIR;
  else process.env.LIRI_DATA_DIR = PREVIOUS_DATA_DIR;
  delete process.env.FEATURE_ALWAYSON;
  await new Promise((resolve) => setTimeout(resolve, 50));
  rmSync(ROOT, { recursive: true, force: true });
});

async function makePending(
  assignmentId: string,
  projectId = 'p-resume'
): Promise<void> {
  await upsertTicketAssignment({
    assignmentId,
    workItemId: `alwayson:${projectId}`,
    executor: 'alwayson',
    state: 'pending',
    projectId,
    origin: 'alwayson',
    startedAt: 1,
    updatedAt: 1,
  });
}

async function waitFor(check: () => boolean, timeoutMs = 500): Promise<void> {
  const start = Date.now();
  while (!check() && Date.now() - start < timeoutMs) {
    await new Promise((resolve) => setTimeout(resolve, 10));
  }
}

describe('O1-2 AlwaysOn pending 重启自动恢复', () => {
  it('有可用 manager ⇒ 关闭旧 pending 并触发项目恢复运行（trigger=human）', async () => {
    const { mkdirSync } = await import('node:fs');
    mkdirSync(projectDir, { recursive: true });
    await makePending('a-resume-ok');
    const manager = new AlwaysOnManager();
    const runtime = manager.registerProject('p-resume', projectDir);
    let executionTrigger: string | undefined;
    runtime.setDiscoveryFn(async () => ({
      id: 'plan-resume',
      summary: '恢复运行',
      actions: [{ type: 'inspect', description: '检查', params: {} }],
      riskLevel: 'low',
    }));
    runtime.setWorkspaceFn(async () => '/tmp/resume-wt');
    runtime.setExecutionFn(async (_ws, trigger) => {
      executionTrigger = trigger;
      return {
        success: true,
        output: '',
        errors: [],
        toolCalls: 0,
        durationMs: 1,
      };
    });
    runtime.setReportFn(async () => '/tmp/resume-report.md');
    runtime.gates.setBusy(true);
    runtime.gates.setLastUserMsg(Date.now());

    await resumePendingAlwaysOnAssignments(manager);
    await waitFor(() => executionTrigger === 'human');

    const old = await listTicketAssignments('alwayson:p-resume');
    expect(old).toHaveLength(1);
    expect(old[0]).toMatchObject({
      assignmentId: 'a-resume-ok',
      state: 'ended',
      reportState: 'blocked',
    });
    expect(old[0]!.recoveryNote).toContain('恢复器');
    expect(await listPendingAssignments()).toEqual([]);
    expect(executionTrigger).toBe('human');
    manager.stop();
  });

  it('无 manager（AlwaysOn 未启动）⇒ 安全取消 pending 为 blocked + recovery note', async () => {
    await makePending('a-resume-none', 'p-off');
    await resumePendingAlwaysOnAssignments(null);
    const rows = await listTicketAssignments('alwayson:p-off');
    expect(rows[0]).toMatchObject({
      state: 'ended',
      reportState: 'blocked',
    });
    expect(rows[0]!.recoveryNote).toContain('AlwaysOn 未启动');
  });

  it('已注册 AlwaysOn 恢复器：sweep 协议接管（manager 就绪时直接恢复）', async () => {
    resetPendingAssignmentResumersForTest();
    ensureAlwaysOnPendingResumerRegistered();
    await makePending('a-resume-sweep', 'p-resume');
    const manager = new AlwaysOnManager();
    const runtime = manager.registerProject('p-resume', projectDir);
    let executed = 0;
    runtime.setDiscoveryFn(async () => null);
    runtime.setWorkspaceFn(async () => '/tmp/x');
    runtime.setExecutionFn(async () => {
      executed += 1;
      return {
        success: true,
        output: '',
        errors: [],
        toolCalls: 0,
        durationMs: 1,
      };
    });
    runtime.setReportFn(async () => '/tmp/r.md');
    // 模拟 activeManager 已就绪：通过模块 setter 注入
    const { setAlwaysOnManager } = await import(
      '../../../src/entrypoints/alwaysOnSupport'
    );
    setAlwaysOnManager(manager);
    const result = await recoverOrphanPendingAssignments({
      now: Date.now(),
      recoveryNote: 'test-note',
    });
    expect(result.resumed.map((r) => r.assignmentId)).toEqual([
      'a-resume-sweep',
    ]);
    expect(result.cancelled).toEqual([]);
    expect(executed).toBe(0);
    setAlwaysOnManager(null);
    manager.stop();
  });
});
