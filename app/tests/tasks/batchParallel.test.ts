// MIT License
// Copyright (c) 2026 190615273@qq.com

/**
 * D2（M3，2026-08-13）：无依赖步骤批次并行测试
 * 验证 executeAllSteps 在注入每步独立 TAORLoop 工厂后并行执行独立步骤；
 * 未注入工厂时回退串行（现状零回归）。
 */
import { describe, it, expect, afterAll } from 'bun:test';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  LongRunningTaskOrchestrator,
  getOrCreateOrchestrator,
  setStepLoopFactory,
} from '../../src/tasks/LongRunningTaskOrchestrator';
import { taskOrchestrator } from '../../src/tasks/TaskOrchestrator';

// 隔离计划持久化目录：测试计划写入临时目录，避免污染用户数据（~/.pyapp/data/plans/）
taskOrchestrator.setPlansDir(mkdtempSync(join(tmpdir(), 'plans-test-')));

// GAI-3：checkpoint 迁入 app.db ⇒ 隔离临时库，避免污染真实 ~/.pyapp/data/app.db
const dataDir = mkdtempSync(join(tmpdir(), 'pdca-batch-parallel-'));
process.env.LIRI_DATA_DIR = dataDir;

afterAll(async () => {
  // 还原进程级注册（本文件注入过步骤 TAORLoop 工厂，避免污染同进程其它测试文件）
  setStepLoopFactory(undefined);
  const { closePdcaCheckpointStore } =
    await import('../../src/tasks/PdcaWorkItemBridge');
  closePdcaCheckpointStore();
  delete process.env.LIRI_DATA_DIR;
  // app.db 句柄可能未即时释放（Windows EBUSY）⇒ 重试删除，且清理失败不影响断言结果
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

function sleep(ms: number): Promise<void> {
  return new Promise((r) => setTimeout(r, ms));
}

/** 构造带并发计数的假 TAORLoop（记录活跃执行数峰值） */
function makeFakeLoop(tracker: { active: number; maxActive: number }) {
  return {
    config: { sessionId: '' },
    runCollect: async () => {
      tracker.active++;
      tracker.maxActive = Math.max(tracker.maxActive, tracker.active);
      await sleep(30);
      tracker.active--;
      return { turnCount: 1, totalTokens: 10 };
    },
  } as never;
}

// 注：不能写成 LongRunningTaskOrchestrator & {...} 交集——其 planId 为 private 成员，
// 交集会因 private 标识符冲突被化简为 never。此处用独立接口，配合构造处的
// `as unknown as` 双重断言访问私有字段（仅测试私有细节用）。
type OrchestratorWithPrivates = {
  planId: string | null;
  setTAORLoopFactory: (
    f: (
      sessionId: string,
      opts?: {
        maxTurnsMultiplier?: number;
        privateInstance?: boolean;
        roleId?: string;
      }
    ) => never
  ) => void;
  executeAllSteps: () => Promise<unknown>;
};

function makeOrchestrator(): OrchestratorWithPrivates {
  const o = new LongRunningTaskOrchestrator(
    `d2-test-${Date.now()}`,
    async () => 'mock-result'
  ) as unknown as OrchestratorWithPrivates;
  return o;
}

describe('executeAllSteps — 无依赖步骤批次并行（D2）', () => {
  it('注入工厂后独立步骤并行执行（maxActive ≥ 2）', async () => {
    const o = makeOrchestrator();
    const plan = taskOrchestrator.createPlan(
      'D2 并行测试',
      ['步骤A', '步骤B', '步骤C'],
      'session-d2'
    );
    o.planId = plan.id;

    const tracker = { active: 0, maxActive: 0 };
    o.setTAORLoopFactory(() => makeFakeLoop(tracker) as never);

    await o.executeAllSteps();

    expect(tracker.maxActive).toBeGreaterThan(1);
  });

  it('未注入工厂时串行执行（maxActive = 1，现状回归）', async () => {
    const o = makeOrchestrator();
    const plan = taskOrchestrator.createPlan(
      'D2 串行测试',
      ['步骤X', '步骤Y', '步骤Z'],
      'session-d2-seq'
    );
    o.planId = plan.id;

    const tracker = { active: 0, maxActive: 0 };
    // 注入共享实例（setTAORLoop）但不注入工厂 → 串行
    const sharedLoop = makeFakeLoop(tracker) as never;
    (o as unknown as { setTAORLoop: (l: never) => void }).setTAORLoop(
      sharedLoop
    );

    await o.executeAllSteps();

    expect(tracker.maxActive).toBe(1);
  });
});

describe('D1: taorLoopFactory 二元签名 opts 透传（LRTO 侧）', () => {
  it('工厂被调用时收到 { privateInstance: true, maxTurnsMultiplier }（opts 不丢）', async () => {
    const o = makeOrchestrator();
    const plan = taskOrchestrator.createPlan(
      'D1 opts 透传',
      ['步骤A'],
      'session-d1'
    );
    o.planId = plan.id;

    const tracker = { active: 0, maxActive: 0 };
    const received: Array<{ sessionId: string; opts?: unknown }> = [];
    o.setTAORLoopFactory((sessionId, opts) => {
      received.push({ sessionId, opts });
      return makeFakeLoop(tracker) as never;
    });

    // 扩容续跑乘子 > 1 → maxTurnsMultiplier 应透传工厂
    (o as unknown as { _stepTurnsMultiplier: number })._stepTurnsMultiplier = 2;

    await o.executeAllSteps();

    expect(received.length).toBeGreaterThan(0);
    // 首参为 LRTO 的 taskId（工厂契约首参即归属实例标识）
    expect(received[0].sessionId).toMatch(/^d2-test-/);
    // D1：二元签名下 opts 不再静默丢失——privateInstance 恒真、乘子透传
    // P1-1 补线：LRO 步骤统一带 executor 角色（台账可按角色聚合）
    expect(received[0].opts).toMatchObject({
      privateInstance: true,
      maxTurnsMultiplier: 2,
      roleId: 'executor',
    });
  });
});

/**
 * **2026-10-08（长程任务「执行不了」根因修复）**：`getOrCreateOrchestrator()` 原先
 * **从不注入** TAORLoop ⇒ 该入口（前端「用编排推进」= `POST /v1/pdca/start`、`/goal start`）
 * 的步骤全部走「纯 LLM 文本执行」：模型看不到工具、工具调用也无处执行
 * （事故 `pdca_muz3wada` 实测 `hasTAORLoop:false`，9 步 / 0 次工具调用）。
 * 现由 chat 层经 `setStepLoopFactory` 注册一次，两条入口同源。
 */
describe('步骤 TAORLoop 工厂注册（setStepLoopFactory → getOrCreateOrchestrator）', () => {
  type WithFactory = { taorLoopFactory?: unknown };

  it('注册后新编排器即带工厂（不再退化纯文本）', () => {
    const tracker = { active: 0, maxActive: 0 };
    setStepLoopFactory(() => makeFakeLoop(tracker) as never);
    const orch = getOrCreateOrchestrator(
      `seam-test-${Date.now().toString(36)}`
    ) as unknown as WithFactory;
    expect(typeof orch.taorLoopFactory).toBe('function');
  });

  it('未注册时保持回退（工厂缺省，不抛错）', () => {
    setStepLoopFactory(undefined);
    const orch = getOrCreateOrchestrator(
      `seam-test-none-${Date.now().toString(36)}`
    ) as unknown as WithFactory;
    expect(orch.taorLoopFactory).toBeUndefined();
  });
});
