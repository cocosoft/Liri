// MIT License
// Copyright (c) 2026 190615273@qq.com

/**
 * Q3（2026-11-30，真机 `session_mx1p0xma_d0be`）：审批卡过期 ⇒ 收口「等待审批」的计划。
 *
 * 锁定的不变量：
 * 1. `paused` 计划的非终态步骤落 `cancelled`（原因如实记为 `approval_expired`），计划落 `failed`；
 * 2. 已完成步骤不被改写；二次调用幂等；
 * 3. 其它会话 / 未暂停的计划不受影响；
 * 4. 结论落盘（重启后不会被 `plan-startup` 当成 running 计划再次续跑）。
 */
import { afterEach, beforeEach, describe, expect, it } from 'bun:test';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'fs';
import { tmpdir } from 'os';
import { join } from 'path';
import {
  TaskOrchestrator,
  type Plan,
  type PlanStep,
} from '../../../src/tasks/TaskOrchestrator.js';

function step(id: string, status: PlanStep['status']): PlanStep {
  return {
    id,
    description: `步骤 ${id}`,
    status,
    taskId: `task_${id}`,
    retryCount: 0,
    maxRetries: 3,
  };
}

function plan(over: Partial<Plan> = {}): Plan {
  const now = new Date().toISOString();
  return {
    id: 'plan_paused',
    description: '等待审批的计划',
    steps: [
      step('s1', 'completed'),
      step('s2', 'running'),
      step('s3', 'pending'),
    ],
    status: 'running',
    createdAt: now,
    lastHeartbeatAt: now,
    sessionId: 'sess-1',
    paused: true,
    ...over,
  };
}

describe('TaskOrchestrator.settlePlansAwaitingApproval', () => {
  let dir: string;
  let orchestrator: TaskOrchestrator;

  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), 'pyapp-plan-expiry-'));
    orchestrator = new TaskOrchestrator();
    orchestrator.setPlansDir(dir);
  });

  afterEach(() => {
    rmSync(dir, { recursive: true, force: true });
  });

  function seed(p: Plan): void {
    writeFileSync(
      join(dir, `plan_${p.id}.json`),
      JSON.stringify(p, null, 2),
      'utf-8'
    );
  }

  it('paused 计划 ⇒ 非终态步骤 cancelled（approval_expired），计划 failed 且落盘', async () => {
    seed(plan());
    await orchestrator.initialize();

    expect(orchestrator.settlePlansAwaitingApproval('sess-1')).toBe(1);

    const settled = orchestrator.getPlan('plan_paused')!;
    expect(settled.status).toBe('failed');
    expect(settled.paused).toBe(false);
    expect(settled.completedAt).toBeDefined();
    expect(settled.steps.map((s) => s.status)).toEqual([
      'completed',
      'cancelled',
      'cancelled',
    ]);
    expect(settled.steps[1].error).toBe('approval_expired');
    expect(settled.steps[2].error).toBe('approval_expired');

    // 落盘：重启加载后不会再被 plan-startup 续跑
    const stored = JSON.parse(
      readFileSync(join(dir, 'plan_plan_paused.json'), 'utf-8')
    ) as Plan;
    expect(stored.status).toBe('failed');
    expect(stored.paused).toBe(false);

    // 幂等：已收口（不再 paused）⇒ 不重复处理
    expect(orchestrator.settlePlansAwaitingApproval('sess-1')).toBe(0);
  });

  it('其它会话 / 未暂停的计划不受影响', async () => {
    seed(plan({ id: 'plan_other', sessionId: 'sess-2' }));
    seed(plan({ id: 'plan_active', paused: false }));
    await orchestrator.initialize();

    expect(orchestrator.settlePlansAwaitingApproval('sess-1')).toBe(0);
    expect(orchestrator.getPlan('plan_other')!.status).toBe('running');
    expect(orchestrator.getPlan('plan_active')!.status).toBe('running');
  });
});
