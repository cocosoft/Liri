// MIT License
// Copyright (c) 2026 190615273@qq.com

/**
 * 特征化测试：`PdcaLauncher.launch()` 的 **PDL 进度回写**（P3-2 外移前置，2026-11-17）
 *
 * 目的：在把 `onStepProgress` 回调整段外移为私有方法**之前**，用测试钉住当前行为：
 * 档位节流（25%/50%/75%/完成，跳过 0%）、`total<=0` 跳过、产物门下的文案与 ✅ 前缀。
 * 外移后本文件必须**逐字不变、全绿**。
 *
 * 注入方式与 `PdcaLauncher-progress.test.ts` 同款（`deps.planLoopFactory` 注入 FakeLoop，
 * 不 mock 模块 —— 避免劫持同进程内其它 PDCA 测试）。
 */

import { afterAll, beforeAll, describe, expect, it } from 'bun:test';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import type { PdcaLauncherDeps } from '../../src/chat/launchers/PdcaLauncher.js';
import type { PlanDrivenLoop } from '../../src/tasks/PlanDrivenLoop.js';
import { PdcaLauncher } from '../../src/chat/launchers/PdcaLauncher.js';
import {
  setLoopRunStoreForTest,
  type LoopRunStore,
} from '@openliri/infra/system/loopRuns';

type StepProgress = {
  completed: number;
  total: number;
  percent: number;
  failed: number;
  cancelled: number;
  artifactGated?: boolean;
  /** 2026-12-11：完成步中未提供结论标记（`PlanProgress.unverified`）的条数 */
  unverified?: number;
};

type PersistedMsg = { content: string; metadata?: Record<string, unknown> };

class FakePlanDrivenLoop {
  static lastConfig: Record<string, unknown> | null = null;
  /** 每个用例可覆盖 run() 的返回（缺省 = 4/4 全完成） */
  static nextResult: Record<string, unknown> | null = null;
  constructor(config: Record<string, unknown>) {
    FakePlanDrivenLoop.lastConfig = config;
  }
  async run(): Promise<Record<string, unknown>> {
    return (
      FakePlanDrivenLoop.nextResult ?? {
        aborted: false,
        budgetExhausted: false,
        stepCount: 4,
        completedSteps: 4,
        failedSteps: 0,
        decomposed: false,
        totalDurationMs: 0,
        // 终态回执会消费这两个字段（此前假结果缺它们 ⇒ 回执映射抛错被外层吞掉）
        stepResults: [],
        blockedSteps: [],
      }
    );
  }
}

describe('PdcaLauncher.launch · PDL 进度回写（特征化）', () => {
  let dataDir: string;
  let persisted: PersistedMsg[] = [];
  /** launch 期间写入的消息（含终态回执）；`persisted` 在 launch 后被清空以便只测进度回调 */
  let launchMessages: PersistedMsg[] = [];

  beforeAll(() => {
    // writePdcaCheckpoint 写 LIRI_DATA_DIR —— 隔离到临时目录，防污染真实数据
    dataDir = mkdtempSync(join(tmpdir(), 'pdca-launcher-progress-'));
    process.env.LIRI_DATA_DIR = dataDir;
    // P1-1 补线：launch 的 catch 分支会写 loop_runs —— fake 掉，避免真库句柄锁住临时目录
    setLoopRunStoreForTest({
      record: async () => {},
    } as unknown as LoopRunStore);
  });

  afterAll(async () => {
    setLoopRunStoreForTest(null);
    const { closePdcaCheckpointStore } =
      await import('../../src/tasks/PdcaWorkItemBridge.js');
    closePdcaCheckpointStore();
    delete process.env.LIRI_DATA_DIR;
    rmSync(dataDir, { recursive: true, force: true });
  });

  async function launchAndCapture(): Promise<(p: StepProgress) => void> {
    persisted = [];
    launchMessages = [];
    const deps = {
      enablePlanDrivenLoop: true,
      taorLoopFactory: () => ({}) as never,
      buildTAORContext: () => ({}),
      sessionMap: new Map(),
      messageService: {
        createAssistantMessage: (content: string, opts?: unknown) => ({
          content,
          ...(opts as object),
        }),
      },
      persistMessage: (_sessionId: string, msg: PersistedMsg) => {
        persisted.push(msg);
        launchMessages.push(msg);
      },
      planLoopFactory: (config: Record<string, unknown>) =>
        new FakePlanDrivenLoop(config) as unknown as PlanDrivenLoop,
    } as unknown as PdcaLauncherDeps;

    await new PdcaLauncher(deps).launch(
      'proj1',
      'desc',
      'sess1',
      undefined,
      true
    );
    // 只保留进度回调产生的消息（launch 自身会写模式提示等消息，与本组判据无关）
    persisted = [];
    const config = FakePlanDrivenLoop.lastConfig as {
      onStepProgress?: (p: StepProgress) => void;
    };
    expect(config?.onStepProgress).toBeDefined();
    return config.onStepProgress!;
  }

  it('0% 与 total<=0 不产消息；50% 产一条并节流；100%（无产物门）产完成文案', async () => {
    const onStepProgress = await launchAndCapture();

    // 0%：跳过首条
    onStepProgress({
      completed: 0,
      total: 4,
      percent: 0,
      failed: 0,
      cancelled: 0,
    });
    expect(persisted).toHaveLength(0);

    // total<=0：跳过
    onStepProgress({
      completed: 0,
      total: 0,
      percent: 0,
      failed: 0,
      cancelled: 0,
    });
    expect(persisted).toHaveLength(0);

    // 50% ⇒ bucket 2 ⇒ 一条「未完全达成」提示
    onStepProgress({
      completed: 2,
      total: 4,
      percent: 50,
      failed: 0,
      cancelled: 0,
    });
    expect(persisted).toHaveLength(1);
    expect(persisted[0].content).toContain('PDCA 未完全达成');
    expect(persisted[0].content).toContain('2/4');
    expect(persisted[0].metadata?.taskType).toBe('pdca-progress');

    // 同档位重复回调 ⇒ 节流，不新增
    onStepProgress({
      completed: 2,
      total: 4,
      percent: 55,
      failed: 0,
      cancelled: 0,
    });
    expect(persisted).toHaveLength(1);

    // 100% 且全部完成、无产物门 ⇒ 完成文案（带 ✅ 前缀）
    onStepProgress({
      completed: 4,
      total: 4,
      percent: 100,
      failed: 0,
      cancelled: 0,
    });
    expect(persisted).toHaveLength(2);
    expect(persisted[1].content).toContain('✅');
    expect(persisted[1].content).toContain('PDCA 执行完成：4/4 步');
  });

  it('100% 但产物门压住 ⇒ 仍报「未完全达成」并说明进度不计', async () => {
    const onStepProgress = await launchAndCapture();

    onStepProgress({
      completed: 4,
      total: 4,
      percent: 100,
      failed: 0,
      cancelled: 0,
      artifactGated: true,
    });

    expect(persisted).toHaveLength(1);
    expect(persisted[0].content).toContain('PDCA 未完全达成');
    expect(persisted[0].content).toContain('本任务尚未产出任何产物');
    expect(persisted[0].content).not.toContain('✅');
  });

  it('未达成 / 未执行步数如实出现在文案里', async () => {
    const onStepProgress = await launchAndCapture();

    onStepProgress({
      completed: 2,
      total: 4,
      percent: 50,
      failed: 1,
      cancelled: 1,
    });

    expect(persisted).toHaveLength(1);
    expect(persisted[0].content).toContain('1 步未达成');
    expect(persisted[0].content).toContain('1 步未执行');
  });

  /**
   * 2026-12-11：步骤打勾但**没有结论标记**（`step_unverified`）不得宣布"执行完成"。
   *
   * 模型忘写 `[STEP_STATUS]` 是常见形态；此前 `isDone` 只看 completed/failed/cancelled，
   * 于是"未证实达成"照样播报 ✅ 完成 —— 与 PDL 汇总（已改为"执行结束…未证实达成"）矛盾。
   */
  it('全部打勾但均未证实（unverified）⇒ 不宣布完成，并如实标注条数', async () => {
    const onStepProgress = await launchAndCapture();

    onStepProgress({
      completed: 4,
      total: 4,
      percent: 100,
      failed: 0,
      cancelled: 0,
      unverified: 4,
    });

    expect(persisted).toHaveLength(1);
    expect(persisted[0].content).toContain('PDCA 未完全达成');
    expect(persisted[0].content).toContain('4 步未证实达成');
    expect(persisted[0].content).not.toContain('PDCA 执行完成');
    expect(persisted[0].content).not.toContain('✅');
  });

  /**
   * 2026-12-11：**终态回执**不得把"未证实达成"说成 ✅ 完成。
   *
   * 与上一例（进度播报）同一口径：模型忘写 `[STEP_STATUS]` 时，PDL 汇总已改"执行结束…
   * 未证实达成"、进度已改"⚠️ 未完全达成"，若终态回执仍 ✅，同一事实出现两种结论。
   */
  it('全部打勾但均未证实 ⇒ 终态回执为 ⚠️ 未完全达成，明细画 ❔（不画 ✅）', async () => {
    FakePlanDrivenLoop.nextResult = {
      aborted: false,
      budgetExhausted: false,
      stepCount: 2,
      completedSteps: 2,
      failedSteps: 0,
      unverifiedSteps: 2,
      decomposed: true,
      totalDurationMs: 0,
      stepResults: [
        {
          stepId: 's1',
          description: '步骤A',
          state: 'completed',
          output: '报告已生成',
          unverified: true,
          durationMs: 0,
          turnCount: 1,
          tokenCount: 1,
        },
        {
          stepId: 's2',
          description: '步骤B',
          state: 'completed',
          output: '报告已校验',
          unverified: true,
          durationMs: 0,
          turnCount: 1,
          tokenCount: 1,
        },
      ],
      blockedSteps: [],
    };
    try {
      await launchAndCapture();
      const terminal = launchMessages.find((m) =>
        m.content.includes('编排任务')
      );
      expect(terminal).toBeDefined();
      expect(terminal!.content).toContain('⚠️');
      expect(terminal!.content).toContain('2 步未证实达成（未提供结论标记）');
      expect(terminal!.content).not.toContain('✅ 编排任务完成');
      // 完成情况明细：未证实画 ❔，不冒充 ✅
      expect(terminal!.content).toContain('❔ 步骤A');
      expect(terminal!.content).not.toContain('✅ 步骤A');
    } finally {
      FakePlanDrivenLoop.nextResult = null;
    }
  });
});
