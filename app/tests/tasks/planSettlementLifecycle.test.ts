// MIT License
// Copyright (c) 2026 190615273@qq.com

/**
 * 计划结算生命周期（2026-12-06，会话 `session_mxbt7dyl9a56812e89` 根因修复）
 *
 * 真机缺陷：轮尾 review 判 retry 会把已完成步骤重新置 pending，但步骤完成时计划已
 * 被结算为 `completed` ⇒ 下一轮 `executeAllSteps` 又写 `running`，出现
 * `completed → running` 回退与「先报完成、后继续跑」的假完成。
 *
 * 本片锁住三条契约：
 *  ① 执行循环内（结算暂缓窗口）`markStep*` 只记步骤状态，不得结算计划；
 *  ② retry 必须经 `reopenPlan` 显式重开（清 `completedAt` + 留审计原因）；
 *  ③ 执行循环内 retry 后，下一轮开始时计划仍为 `running`，终态只在循环裁决后出现。
 */
import { afterAll, afterEach, describe, expect, it } from 'bun:test';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { LongRunningTaskOrchestrator } from '../../src/tasks/LongRunningTaskOrchestrator';
import { taskOrchestrator } from '../../src/tasks/TaskOrchestrator';
import type { Plan } from '../../src/tasks/TaskOrchestrator';
import { decideStep } from '../../src/tasks/lro/stepReviewDecide';
import type { StepReviewDecideDeps } from '../../src/tasks/lro/stepReviewDecide';
import type { AgentIsolation } from '../../src/agent/AgentIsolation';

taskOrchestrator.setPlansDir(mkdtempSync(join(tmpdir(), 'plans-settle-')));

const dataDir = mkdtempSync(join(tmpdir(), 'pdca-settle-'));
process.env.LIRI_DATA_DIR = dataDir;

afterEach(() => {
  delete process.env.PDCA_GOAL_EVALUATE;
  delete process.env.PDCA_PENDING_ACCEPTANCE;
  delete process.env.TASK_GOAL_MAX_TURNS;
  delete process.env.TASK_GOAL_MAX_STEPS;
  delete process.env.TASK_GOAL_STALL_ROUNDS;
});

afterAll(() => {
  delete process.env.LIRI_DATA_DIR;
  try {
    rmSync(dataDir, {
      recursive: true,
      force: true,
      maxRetries: 5,
      retryDelay: 100,
    });
  } catch {
    /* 临时目录清理失败不影响测试结论 */
  }
});

describe('计划结算暂缓（执行循环内不提前 completed）', () => {
  it('暂缓窗口内 markStepCompleted 只落步骤状态，计划保持 running 且无 completedAt', () => {
    const plan = taskOrchestrator.createPlan(
      '结算暂缓',
      ['步骤A'],
      'session-settle-defer'
    );
    const step = plan.steps[0]!;
    plan.status = 'running';

    taskOrchestrator.beginPlanSettlementDeferral(plan.id);
    try {
      expect(taskOrchestrator.isPlanSettlementDeferred(plan.id)).toBe(true);
      taskOrchestrator.markStepCompleted(step.id, 'done');

      expect(step.status).toBe('completed');
      expect(plan.status).toBe('running');
      expect(plan.completedAt).toBeUndefined();
    } finally {
      taskOrchestrator.endPlanSettlementDeferral(plan.id);
    }

    expect(taskOrchestrator.isPlanSettlementDeferred(plan.id)).toBe(false);
  });

  it('暂缓窗口内步失败同样不得把计划结算为 failed', () => {
    const plan = taskOrchestrator.createPlan(
      '结算暂缓-失败',
      ['步骤A'],
      'session-settle-defer-failed'
    );
    const step = plan.steps[0]!;
    plan.status = 'running';

    taskOrchestrator.beginPlanSettlementDeferral(plan.id);
    try {
      taskOrchestrator.markStepFailed(step.id, 'boom');
      expect(step.status).toBe('failed');
      expect(plan.status).toBe('running');
      expect(plan.completedAt).toBeUndefined();
    } finally {
      taskOrchestrator.endPlanSettlementDeferral(plan.id);
    }
  });
});

describe('reopenPlan：唯一的 completed/failed → running 回退入口', () => {
  it('重开 completed 计划 ⇒ running，并清空 completedAt', () => {
    const plan = taskOrchestrator.createPlan(
      '重开计划',
      ['步骤A'],
      'session-reopen'
    );
    const step = plan.steps[0]!;
    taskOrchestrator.markStepCompleted(step.id, 'done');

    expect(plan.status).toBe('completed');
    expect(plan.completedAt).toBeDefined();

    expect(taskOrchestrator.reopenPlan(plan.id, 'retry_reopen')).toBe(true);
    expect(plan.status).toBe('running');
    expect(plan.completedAt).toBeUndefined();
  });

  it('aborted 计划不可重开（返回 false，状态不变）', () => {
    const plan = taskOrchestrator.createPlan(
      '重开-已中止',
      ['步骤A'],
      'session-reopen-aborted'
    );
    plan.status = 'aborted';
    plan.completedAt = new Date().toISOString();

    expect(taskOrchestrator.reopenPlan(plan.id, 'retry_reopen')).toBe(false);
    expect(plan.status).toBe('aborted');
    expect(plan.completedAt).toBeDefined();
  });
});

function makeDecideDeps(plan: Plan): StepReviewDecideDeps {
  const deps: StepReviewDecideDeps = {
    taskId: 'task-settle',
    planId: plan.id,
    sessionId: plan.sessionId,
    isolation: {
      abortController: new AbortController(),
    } as unknown as AgentIsolation,
    executor: (async () => undefined) as never,
    verifier: {} as never,
    reviewGate: {} as never,
    getPlan: () => plan,
    recordLifecycle: () => {},
    recordEscalation: async () => {},
    previousStepDurationMs: () => undefined,
    reopenPlan: (planId, reason) => taskOrchestrator.reopenPlan(planId, reason),
  };
  return deps;
}

describe('decideStep(retry)：显式重开已结算计划', () => {
  it('计划已 completed ⇒ retry 先重开为 running，再置步骤 pending', async () => {
    const plan = taskOrchestrator.createPlan(
      'retry 重开',
      ['步骤A'],
      'session-retry-reopen'
    );
    const step = plan.steps[0]!;
    step.status = 'completed';
    step.retryCount = 0;
    step.maxRetries = 3;
    plan.status = 'completed';
    plan.completedAt = new Date().toISOString();

    await decideStep(step.id, 'retry', makeDecideDeps(plan));

    expect(step.status).toBe('pending');
    expect(step.retryCount).toBe(1);
    expect(plan.status).toBe('running');
    expect(plan.completedAt).toBeUndefined();
  });
});

interface OrchestratorUnderTest {
  planId: string | null;
  executeAllSteps: () => Promise<unknown>;
  decideStep: (stepId: string, decision: 'retry' | 'approved') => Promise<void>;
  autoDecideStep: (stepId: string) => Promise<unknown>;
  _runExecuteDecideLoop: () => Promise<{ phase: string }>;
}

function makeOrchestrator(): OrchestratorUnderTest {
  const taskId = `settle-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`;
  return new LongRunningTaskOrchestrator(
    taskId,
    async () => 'noop'
  ) as unknown as OrchestratorUnderTest;
}

describe('执行循环：retry 不产生提前结算', () => {
  it('第一轮 retry 后，第二轮开始时计划仍为 running；终态只在循环裁决后写入', async () => {
    process.env.PDCA_GOAL_EVALUATE = 'false';
    const o = makeOrchestrator();
    const plan = taskOrchestrator.createPlan(
      '轮内 retry 不结算',
      ['步骤A'],
      'session-loop-retry'
    );
    const step = plan.steps[0]!;
    step.maxRetries = 3;
    o.planId = plan.id;

    let round = 0;
    let statusAtSecondRound: string | undefined;
    o.executeAllSteps = async () => {
      round += 1;
      if (round === 2) statusAtSecondRound = plan.status;
      plan.status = 'running';
      step.decision = undefined;
      // 走真实 markStepCompleted：结算暂缓窗口应由执行循环开启
      taskOrchestrator.markStepCompleted(step.id, `round-${round}`);
      return plan;
    };
    o.autoDecideStep = async (stepId) => {
      if (round === 1) {
        await o.decideStep(stepId, 'retry');
        return 'retry';
      }
      step.decision = 'approved';
      return 'approved';
    };

    const status = await o._runExecuteDecideLoop();

    expect(round).toBe(2);
    // 关键断言：retry 之后、下一轮开始时，计划没有被提前结算
    expect(statusAtSecondRound).toBe('running');
    expect(plan.completedAt).toBeDefined();
    expect(plan.status).toBe('completed');
    expect(status.phase).toBe('completed');
  });
});
