/**
 * O1-2：人类显式触发 AlwaysOn 项目立即运行（human 优先槽位 + 后台门控豁免）
 */
import { afterEach, describe, expect, it } from 'bun:test';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { DiscoveryGates } from '../../../src/tasks/alwayson/DiscoveryGates';
import { SignalWatcher } from '../../../src/tasks/alwayson/SignalWatcher';
import { AlwaysOnRuntime } from '../../../src/tasks/alwayson/AlwaysOnRuntime';
import { AlwaysOnManager } from '../../../src/tasks/alwayson/AlwaysOnManager';
import {
  DEFAULT_ALWAYSON_CONFIG,
  type DiscoveryPlan,
  type ExecutionResult,
} from '../../../src/tasks/alwayson/types';
import { resolveAlwaysOnAssignmentAdmission } from '../../../src/entrypoints/alwaysOnSupport';

const PLAN: DiscoveryPlan = {
  id: 'plan-human-1',
  summary: '人工触发检查',
  actions: [{ type: 'inspect', description: '检查状态', params: {} }],
  riskLevel: 'low',
};

const RESULT: ExecutionResult = {
  success: true,
  output: '',
  errors: [],
  toolCalls: 0,
  durationMs: 1,
};

const dirs: string[] = [];

function makeTempDir(): string {
  const dir = mkdtempSync(join(tmpdir(), 'alwayson-human-'));
  dirs.push(dir);
  return dir;
}

afterEach(() => {
  for (const dir of dirs.splice(0)) {
    try {
      rmSync(dir, { recursive: true, force: true });
    } catch {
      /* best-effort */
    }
  }
});

describe('DiscoveryGates.evaluateHumanTrigger（O1-2）', () => {
  it('跳过忙碌/用户活跃/冷却/日预算，但保留全局禁用/项目暂停/路径缺失', () => {
    const dir = makeTempDir();
    const gates = new DiscoveryGates(
      { ...DEFAULT_ALWAYSON_CONFIG, dailyBudget: 1 },
      new SignalWatcher(2000, [dir]),
      dir
    );
    gates.setBusy(true);
    gates.setLastUserMsg(Date.now());
    gates.setLastRun(Date.now());
    gates.recordRun();
    expect(gates.evaluate().passed).toBe(false);
    expect(gates.evaluateHumanTrigger().passed).toBe(true);

    gates.setProjectPaused(true);
    expect(gates.evaluateHumanTrigger()).toMatchObject({
      passed: false,
      reason: 'project_disabled',
    });
    gates.setProjectPaused(false);
    gates.setEnabled(false);
    expect(gates.evaluateHumanTrigger()).toMatchObject({
      passed: false,
      reason: 'disabled',
    });

    const missing = new DiscoveryGates(
      DEFAULT_ALWAYSON_CONFIG,
      new SignalWatcher(2000, [dir]),
      join(dir, 'missing-project')
    );
    expect(missing.evaluateHumanTrigger()).toMatchObject({
      passed: false,
      reason: 'project_missing',
    });
  });
});

describe('AlwaysOnRuntime.tryRunHuman（O1-2）', () => {
  it('用户活跃/忙碌时仍可运行，且执行阶段收到 trigger=human、不消耗后台日预算', async () => {
    const dir = makeTempDir();
    const runtime = new AlwaysOnRuntime(
      { dailyBudget: 1, recentUserMsgMinutes: 5 },
      dir
    );
    runtime.gates.setBusy(true);
    runtime.gates.setLastUserMsg(Date.now());
    runtime.gates.setLastRun(Date.now());
    runtime.gates.recordRun();

    let discoveryCalls = 0;
    const triggers: Array<string | undefined> = [];
    let reportCalls = 0;
    runtime.setDiscoveryFn(async () => {
      discoveryCalls += 1;
      return PLAN;
    });
    runtime.setWorkspaceFn(async () => '/tmp/human-wt');
    runtime.setExecutionFn(async (_ws, trigger) => {
      triggers.push(trigger);
      return RESULT;
    });
    runtime.setReportFn(async () => {
      reportCalls += 1;
      return '/tmp/human-report.md';
    });

    await runtime.tryRunHuman();

    expect(discoveryCalls).toBe(1);
    expect(triggers).toEqual(['human']);
    expect(reportCalls).toBe(1);
    expect(runtime.resourceArbiter.isBusy()).toBe(false);
    // human 触发不扣减后台日预算
    expect(runtime.gates.snapshot().todayCount).toBe(1);
  });

  it('项目暂停时 human 触发同样被硬门控拦截', async () => {
    const dir = makeTempDir();
    const runtime = new AlwaysOnRuntime({}, dir);
    runtime.gates.setProjectPaused(true);
    let discoveryCalls = 0;
    runtime.setDiscoveryFn(async () => {
      discoveryCalls += 1;
      return PLAN;
    });
    await runtime.tryRunHuman();
    expect(discoveryCalls).toBe(0);
  });
});

describe('resolveAlwaysOnAssignmentAdmission（O1-2 entry 映射）', () => {
  it('human ⇒ origin=user + priority=human + user 幂等 key', () => {
    expect(
      resolveAlwaysOnAssignmentAdmission({
        trigger: 'human',
        workItemId: 'alwayson:p-1',
        assignmentId: 'plan-1',
      })
    ).toEqual({
      origin: 'user',
      priority: 'human',
      idempotencyKey: 'user:alwayson:p-1:plan-1',
    });
  });

  it('system/缺省 ⇒ origin=alwayson + priority=worker', () => {
    expect(
      resolveAlwaysOnAssignmentAdmission({
        workItemId: 'alwayson:p-1',
        assignmentId: 'plan-2',
      })
    ).toEqual({
      origin: 'alwayson',
      priority: 'worker',
      idempotencyKey: 'alwayson:alwayson:p-1:plan-2',
    });
  });
});

describe('AlwaysOnManager.triggerHumanRun（O1-2 入口）', () => {
  it('未注册项目 ⇒ not_found；预检通过 ⇒ accepted 并异步跑 human 轮', async () => {
    const dir = makeTempDir();
    const manager = new AlwaysOnManager();
    expect(manager.triggerHumanRun('missing')).toEqual({ status: 'not_found' });

    const runtime = manager.registerProject('p-human', dir);
    runtime.gates.setBusy(true);
    runtime.gates.setLastUserMsg(Date.now());
    let triggerSeen: string | undefined;
    runtime.setDiscoveryFn(async () => PLAN);
    runtime.setWorkspaceFn(async () => '/tmp/human-wt');
    runtime.setExecutionFn(async (_ws, trigger) => {
      triggerSeen = trigger;
      return RESULT;
    });
    runtime.setReportFn(async () => '/tmp/human-report.md');

    expect(manager.triggerHumanRun('p-human')).toEqual({ status: 'accepted' });
    await new Promise((resolve) => setTimeout(resolve, 20));
    expect(triggerSeen).toBe('human');
    manager.stop();
  });

  it('项目暂停 ⇒ blocked(project_disabled)，不启动', () => {
    const dir = makeTempDir();
    const manager = new AlwaysOnManager();
    const runtime = manager.registerProject('p-paused', dir);
    runtime.gates.setProjectPaused(true);
    expect(manager.triggerHumanRun('p-paused')).toEqual({
      status: 'gate_rejected',
      reason: 'project_disabled',
    });
    manager.stop();
  });
});
