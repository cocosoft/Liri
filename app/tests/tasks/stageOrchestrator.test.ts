// MIT License
// Copyright (c) 2026 190615273@qq.com

/**
 * D1（M7）：StageOrchestrator 2 阶段 MVP 测试
 * 阶段流转（requirement→design）、审批门（stage_awaiting_approval）、
 * checkpoint 恢复、buildStagePrompt 基线注入。
 */
import { afterAll, describe, it, expect } from 'bun:test';
import { mkdtempSync, rmSync } from 'fs';
import { tmpdir } from 'os';
import { join } from 'path';
import {
  StageOrchestrator,
  buildStagePrompt,
  readStageChildOutcome,
  resolveStageScale,
  type StageChainRecord,
} from '../../src/tasks/StageOrchestrator';
import { readPdcaCheckpoint } from '../../src/tasks/PdcaWorkItemBridge';
import { writePdcaCheckpoint } from '../../src/tasks/PdcaWorkItemBridge';

// GAI-3：checkpoint / WorkItem 迁入 app.db（`resolveDbPath()` 读 LIRI_DATA_DIR）
// ⇒ 隔离临时库，避免污染真实 ~/.pyapp/data/app.db
const dataDir = mkdtempSync(join(tmpdir(), 'stage-orchestrator-'));
process.env.LIRI_DATA_DIR = dataDir;

afterAll(async () => {
  const { closePdcaCheckpointStore } =
    await import('../../src/tasks/PdcaWorkItemBridge');
  closePdcaCheckpointStore();
  // P1-1（2026-12-03）：run() 收尾会写 loop_runs（同库）；先关连接再删目录，
  // 否则 Windows 上 SQLite 句柄未释放 ⇒ rm EBUSY
  const { getLoopRunStore } = await import('@openliri/infra/system/loopRuns');
  await getLoopRunStore().close();
  delete process.env.LIRI_DATA_DIR;
  rmSync(dataDir, { recursive: true, force: true });
});

const deps = (calls: string[], tokens = 10) => ({
  runStage: async (stage: { id: string }, chain: StageChainRecord) => {
    calls.push(stage.id);
    return { artifact: `产物-${stage.id}`, tokens };
  },
  // P0：单测不触真实收件箱（真实卡读写由 stageApproval 的集成用例覆盖）
  cardIO: {
    open: async () => null,
    expire: async () => {},
  },
});

describe('StageOrchestrator — 2 阶段链（D1/M7）', () => {
  it('requirement 阶段完成后停在审批门（stage_awaiting_approval）', async () => {
    const calls: string[] = [];
    const orch = StageOrchestrator.create(
      'stage-test-1',
      '开发一个结算模块',
      's-1',
      deps(calls)
    );

    const status = await orch.run();

    expect(calls).toEqual(['requirement']); // design 未执行（等审批）
    expect(status.phase).toBe('stage_awaiting_approval');
    expect(status.currentStage).toBe('requirement');
    const req = status.stages.find((s) => s.id === 'requirement');
    expect(req?.status).toBe('awaiting_approval');
    expect(req?.artifact).toBe('产物-requirement');
    expect(status.stages.find((s) => s.id === 'design')?.status).toBe(
      'pending'
    );
  });

  it('approve（resumeAfterApproval）后进入 design 并完成阶段链', async () => {
    const calls: string[] = [];
    const orch = StageOrchestrator.create(
      'stage-test-2',
      '开发一个结算模块',
      's-2',
      deps(calls)
    );

    await orch.run(); // 停在审批门
    const status = await orch.resumeAfterApproval();

    expect(calls).toEqual(['requirement', 'design']);
    expect(status.phase).toBe('completed');
    expect(status.stages.find((s) => s.id === 'design')?.status).toBe(
      'completed'
    );
  });

  it('B2：autoApproveStages ⇒ 跳过阶段审批，一气呵成到 completed', async () => {
    const calls: string[] = [];
    const orch = StageOrchestrator.create(
      'stage-test-demand',
      '做一个记账小工具',
      's-demand',
      deps(calls),
      undefined,
      undefined,
      { autoApproveStages: true, demand: true }
    );

    const status = await orch.run();

    expect(calls).toEqual(['requirement', 'design']);
    expect(status.phase).toBe('completed');
    // 审批门为 auto ⇒ 不再出现 stage_awaiting_approval
    expect(status.stages.every((s) => s.approval === 'auto')).toBe(true);
    // B13：父级检查点自带 demand 身份（指标 4 取数按顶层行分组）
    const ck = await readPdcaCheckpoint('stage-test-demand');
    expect(ck?.demand).toBe(true);
  });

  it('B13：子 PDCA 挂在工具审批 ⇒ 阶段链停在审批门（不误报阶段完成）', async () => {
    const calls: string[] = [];
    const orch = StageOrchestrator.create(
      'stage-test-paused',
      '做一个记账小工具',
      's-paused',
      {
        runStage: async (stage) => {
          calls.push(stage.id);
          return { artifact: `产物-${stage.id}`, tokens: 10, paused: true };
        },
        cardIO: { open: async () => null, expire: async () => {} },
      },
      undefined,
      undefined,
      { autoApproveStages: true }
    );

    const status = await orch.run();

    // 不得继续跑 design，也不得给出交付清单（阶段并未真正完成）
    expect(calls).toEqual(['requirement']);
    expect(status.phase).toBe('stage_awaiting_approval');
    expect(status.deliveryManifest).toBeUndefined();
    expect(status.stages.find((s) => s.id === 'requirement')?.status).toBe(
      'awaiting_approval'
    );
  });

  it('B13：子 PDCA 失败 ⇒ 阶段链失败收尾（不误报完成）', async () => {
    const calls: string[] = [];
    const orch = StageOrchestrator.create(
      'stage-test-failed',
      '做一个记账小工具',
      's-failed',
      {
        runStage: async (stage) => {
          calls.push(stage.id);
          return {
            artifact: '',
            tokens: 5,
            failed: true,
            error: '子 PDCA 计划失败：需求不清晰',
          };
        },
      },
      undefined,
      undefined,
      { autoApproveStages: true }
    );

    const status = await orch.run();

    expect(calls).toEqual(['requirement']);
    expect(status.phase).toBe('failed');
    expect(status.deliveryManifest).toBeUndefined();
    expect(status.stages.find((s) => s.id === 'requirement')?.status).toBe(
      'failed'
    );
    // 2026-12-06：失败原因随阶段记录保留，供终态回执如实显示
    expect(status.stages.find((s) => s.id === 'requirement')?.error).toContain(
      '需求不清晰'
    );
  });

  it('非审批挂起状态调用 resumeAfterApproval 抛错', async () => {
    const orch = StageOrchestrator.create('stage-test-3', 'x', 's-3', deps([]));
    await expect(orch.resumeAfterApproval()).rejects.toThrow();
  });

  it('checkpoint 持久化后 fromCheckpoint 可恢复阶段链', async () => {
    const calls: string[] = [];
    const orch = StageOrchestrator.create(
      'stage-test-4',
      '开发结算模块',
      's-4',
      deps(calls)
    );
    await orch.run(); // 停在审批门并落 checkpoint

    const restored = await StageOrchestrator.fromCheckpoint(
      'stage-test-4',
      deps([])
    );
    expect(restored).not.toBeNull();
    const status = restored!.getStatus();
    expect(status.phase).toBe('stage_awaiting_approval');
    expect(status.stages.find((s) => s.id === 'requirement')?.status).toBe(
      'awaiting_approval'
    );

    // 恢复后可继续审批 → design
    const final = await restored!.resumeAfterApproval();
    expect(final.phase).toBe('completed');
  });

  it('buildStagePrompt：design 阶段注入 requirement 产物基线', () => {
    const chain: StageChainRecord = {
      taskId: 't',
      description: '开发结算模块',
      sessionId: 's',
      currentStage: 'design',
      phase: 'running',
      totalTokens: 0,
      budgetLimitTokens: 0,
      budgetPolicy: 'terminate',
      updatedAt: '',
      stages: [
        {
          id: 'requirement',
          name: '需求分析',
          approval: 'stage_approval',
          status: 'completed',
          pdcaTaskId: 't_requirement',
          artifact: 'PRD：支持微信支付',
        },
        {
          id: 'design',
          name: '设计',
          approval: 'auto',
          status: 'pending',
          pdcaTaskId: 't_design',
        },
      ],
    };
    const prompt = buildStagePrompt(chain.stages[1], chain);
    expect(prompt).toContain('PRD：支持微信支付');
    expect(prompt).toContain('需求规格说明');
  });
});

describe('阶段子任务结局判据（真机 pdca_mw9uuur1 修复）', () => {
  const child = (status: {
    phase: string;
    lastError?: string;
    plan?: { status?: string; steps?: Array<{ status?: string }> };
  }) => ({ getStatus: () => status });

  it('phase=execute 但计划里有 failed 步 ⇒ failed', () => {
    expect(
      readStageChildOutcome(
        child({
          phase: 'execute',
          plan: { status: 'running', steps: [{ status: 'failed' }] },
        })
      )
    ).toEqual({ failed: true });
  });

  it('plan.status=failed ⇒ failed（即使 phase 仍是 execute）', () => {
    expect(
      readStageChildOutcome(
        child({ phase: 'execute', plan: { status: 'failed', steps: [] } })
      )
    ).toEqual({ failed: true });
  });

  // 2026-12-06（真机 session_mxaxhbevc6e723c708）：失败必须带回真实原因。
  it('子 PDCA 带 lastError ⇒ 结局携带 error（供终态回执点名阶段原因）', () => {
    expect(
      readStageChildOutcome(
        child({
          phase: 'failed',
          lastError: '需求评审未通过：验收标准缺失',
        })
      )
    ).toEqual({ failed: true, error: '需求评审未通过：验收标准缺失' });
    // 空白 lastError 不携带（不制造空错误）
    expect(
      readStageChildOutcome(child({ phase: 'failed', lastError: '  ' }))
    ).toEqual({ failed: true });
  });

  it('全部完成 ⇒ 无结局标记；phase=failed / 挂起审批仍分别判失败与暂停', () => {
    expect(
      readStageChildOutcome(
        child({
          phase: 'execute',
          plan: { status: 'running', steps: [{ status: 'completed' }] },
        })
      )
    ).toEqual({});
    expect(readStageChildOutcome(child({ phase: 'failed' }))).toEqual({
      failed: true,
    });
    expect(
      readStageChildOutcome(child({ phase: 'stage_awaiting_approval' }))
    ).toEqual({ paused: true });
  });
});

describe('P2：阶段模板按规模分型', () => {
  const makeChain = (description: string): StageChainRecord =>
    StageOrchestrator.create('scale-test', description, 's-scale', {
      runStage: async () => ({ artifact: '', tokens: 0 }),
    }).getStatus();

  it('短目标 ⇒ trivial；长目标 ⇒ standard（复用 PDL 复杂度阈值）', () => {
    expect(resolveStageScale('创建工作区根目录的 hello.txt')).toBe('trivial');
    expect(resolveStageScale('请'.repeat(200))).toBe('standard');
  });

  it('trivial 的 requirement 阶段只要精简需求说明，不再要求多章 PRD', () => {
    const chain = makeChain('创建工作区根目录的 hello.txt');
    const prompt = buildStagePrompt(chain.stages[0]!, chain);
    expect(prompt).toContain('精简需求说明');
    expect(prompt).not.toContain('请产出需求规格说明（PRD）');
  });

  it('standard 的 requirement 阶段保持完整 PRD 模板', () => {
    const chain = makeChain('请'.repeat(200));
    const prompt = buildStagePrompt(chain.stages[0]!, chain);
    expect(prompt).toContain('需求规格说明（PRD）');
  });
});

describe('StageOrchestrator — 成本护栏（D4/M4）', () => {
  it('阶段边界累计 token 到父级 totalTokens', async () => {
    const calls: string[] = [];
    const orch = StageOrchestrator.create(
      'budget-test-1',
      'x',
      's',
      deps(calls, 25)
    );
    await orch.run(); // requirement 25 tokens
    const status = orch.getStatus();
    expect(status.totalTokens).toBe(25);
  });

  it('超限 terminate：阶段链失败且后续阶段不执行', async () => {
    const calls: string[] = [];
    const orch = StageOrchestrator.create(
      'budget-test-2',
      'x',
      's',
      deps(calls, 120),
      { budgetLimitTokens: 100, budgetPolicy: 'terminate' }
    );
    const status = await orch.run();

    expect(calls).toEqual(['requirement']); // design 未执行
    expect(status.phase).toBe('failed');
    expect(status.budgetExhausted).toBe(true);
  });

  it('超限 warn：警告后继续执行', async () => {
    const calls: string[] = [];
    const orch = StageOrchestrator.create(
      'budget-test-3',
      'x',
      's',
      deps(calls, 120),
      { budgetLimitTokens: 100, budgetPolicy: 'warn' }
    );
    await orch.run();
    await orch.resumeAfterApproval(); // design 继续

    expect(calls).toEqual(['requirement', 'design']);
    expect(orch.getStatus().budgetExhausted).toBe(true);
    expect(orch.getStatus().phase).toBe('completed');
  });
});

describe('StageOrchestrator — 交付阶段（D6/M8）', () => {
  const runToDelivered = async (taskId: string, tokens = 10) => {
    const calls: string[] = [];
    const orch = StageOrchestrator.create(
      taskId,
      '开发结算模块',
      's',
      deps(calls, tokens)
    );
    await orch.run(); // requirement 停在审批门
    await orch.resumeAfterApproval(); // design + delivery 完成
    return { orch, calls };
  };

  it('全部阶段完成后生成交付清单（打包产物 + 总 tokens + pending）', async () => {
    const { orch, calls } = await runToDelivered('d6-test-1', 25);

    // delivery 为合成阶段：不执行子 PDCA，仅一次审批门
    expect(calls).toEqual(['requirement', 'design']);
    const status = orch.getStatus();
    expect(status.phase).toBe('completed');
    expect(status.stages.find((s) => s.id === 'delivery')?.status).toBe(
      'completed'
    );

    const manifest = status.deliveryManifest;
    expect(manifest).toBeDefined();
    expect(manifest!.taskId).toBe('d6-test-1');
    expect(manifest!.totalTokens).toBe(50); // requirement 25 + design 25
    expect(manifest!.budgetLimitTokens).toBe(0);
    expect(manifest!.acceptance).toBe('pending');
    expect(manifest!.deliveredAt).toBeTruthy();
    // 各阶段产物完整打包（交付物）
    expect(manifest!.artifacts['requirement']).toBe('产物-requirement');
    expect(manifest!.artifacts['design']).toBe('产物-design');
    // 阶段行含产物预览
    const designRow = manifest!.stages.find((s) => s.id === 'design');
    expect(designRow?.artifactPreview).toContain('产物-design');
  });

  it('markDeliveryAccepted 置验收标记并持久化', async () => {
    const { orch } = await runToDelivered('d6-test-2');

    const accepted = await orch.markDeliveryAccepted();
    expect(accepted.deliveryAccepted).toBe(true);
    expect(accepted.deliveryManifest!.acceptance).toBe('accepted');

    // 持久化后 fromCheckpoint 恢复可见
    const restored = await StageOrchestrator.fromCheckpoint(
      'd6-test-2',
      deps([])
    );
    expect(restored!.getStatus().deliveryAccepted).toBe(true);
    expect(restored!.getStatus().deliveryManifest!.acceptance).toBe('accepted');
  });

  it('未交付（未到 completed）调用 markDeliveryAccepted 抛错', async () => {
    const orch = StageOrchestrator.create('d6-test-3', 'x', 's', deps([]));
    await orch.run(); // 停在审批门，未交付
    await expect(orch.markDeliveryAccepted()).rejects.toThrow();
  });
});

describe('StageOrchestrator — 需求追踪贯穿（D3 消费/偏差 2）', () => {
  it('create 传入 requirementId → record 携带 + prompt 注入 + 交付清单贯穿', async () => {
    const calls: string[] = [];
    const orch = StageOrchestrator.create(
      'req-test-1',
      '开发结算模块',
      's',
      deps(calls, 10),
      undefined,
      'req_abc123def456'
    );

    // record 携带
    expect(orch.getStatus().requirementId).toBe('req_abc123def456');

    // requirement 阶段 prompt 注入需求追踪 ID（产物须标注证据）
    const reqStage = orch.getStatus().stages[0];
    const prompt = buildStagePrompt(reqStage, orch.getStatus());
    expect(prompt).toContain('req_abc123def456');
    expect(prompt).toContain('需求追踪 ID');

    // 走完整阶段链（提需求→审批→设计→交付）
    await orch.run(); // 停在审批门
    await orch.resumeAfterApproval();

    // 交付清单贯穿 requirementId
    const manifest = orch.getStatus().deliveryManifest;
    expect(manifest).toBeDefined();
    expect(manifest!.requirementId).toBe('req_abc123def456');
    expect(calls).toEqual(['requirement', 'design']); // delivery 合成阶段
  });
});

describe('批次 5 — 阶段链收口后续跑（resumeAfterAbort）', () => {
  it('停在审批门的阶段 ⇒ 回到审批门，已完成阶段的产物不重跑', async () => {
    const calls: string[] = [];
    const orch = StageOrchestrator.create(
      'stage-abort-1',
      '开发结算模块',
      's-abort-1',
      deps(calls)
    );
    await orch.run(); // requirement 完成 → 停在审批门
    expect(calls).toEqual(['requirement']);

    // 模拟审批卡过期 / 孤儿扫描收口父检查点
    await writePdcaCheckpoint('stage-abort-1', {
      phase: 'abort',
      status: 'abort',
      abortedBy: 'orphan_scan',
    });

    const resumedCalls: string[] = [];
    const restored = await StageOrchestrator.fromCheckpoint(
      'stage-abort-1',
      deps(resumedCalls)
    );
    expect(restored).not.toBeNull();

    const status = await restored!.resumeAfterAbort();
    // 回到审批门 ⇒ 不重跑 requirement（产物已产出）
    expect(resumedCalls).toEqual([]);
    expect(status.phase).toBe('stage_awaiting_approval');
    expect(status.stages.find((s) => s.id === 'requirement')?.artifact).toBe(
      '产物-requirement'
    );

    // 落盘状态已复位（不再是 abort / 归因已清除）
    const ck = await readPdcaCheckpoint('stage-abort-1');
    expect(ck?.phase).toBe('stage_awaiting_approval');
    expect(ck?.status).toBe('started');
    expect(ck?.abortedBy).toBeUndefined();

    // 审批后继续：只补跑 design
    const final = await restored!.resumeAfterApproval();
    expect(resumedCalls).toEqual(['design']);
    expect(final.phase).toBe('completed');
  });

  it('被中断在半途的阶段 ⇒ 回落 pending 重跑（没有可用产物）', async () => {
    const record = StageOrchestrator.create(
      'stage-abort-2',
      '开发结算模块',
      's-abort-2',
      deps([])
    ).getStatus();
    const requirement = record.stages.find((s) => s.id === 'requirement')!;
    requirement.status = 'running';
    record.phase = 'abort';
    await writePdcaCheckpoint('stage-abort-2', {
      ...record,
      phase: 'abort',
      status: 'abort',
      abortedBy: 'startup_scan',
    });

    const calls: string[] = [];
    const restored = await StageOrchestrator.fromCheckpoint(
      'stage-abort-2',
      deps(calls)
    );
    const status = await restored!.resumeAfterAbort();

    expect(calls).toEqual(['requirement']);
    expect(status.phase).toBe('stage_awaiting_approval');
    expect(status.stages.find((s) => s.id === 'requirement')?.status).toBe(
      'awaiting_approval'
    );
  });

  it('非 abort 相位调用 ⇒ 抛 STAGE_NOT_ABORTED（不得把正常链当收口后恢复）', async () => {
    const orch = StageOrchestrator.create(
      'stage-abort-3',
      'x',
      's-abort-3',
      deps([])
    );
    await expect(orch.resumeAfterAbort()).rejects.toThrow();
  });
});

describe('P0 — 阶段审批接入收件箱卡（可发现 / 可回复）', () => {
  it('停在审批门 ⇒ 建卡并把 inboxId 落进 checkpoint；批准后卡置过期', async () => {
    const opened: Array<{
      taskId: string;
      sessionId: string;
      stageId: string;
      stageName: string;
    }> = [];
    const expired: string[] = [];
    const orch = StageOrchestrator.create(
      'stage-card-1',
      '开发结算模块',
      's-card-1',
      {
        runStage: async () => ({ artifact: 'PRD', tokens: 1 }),
        cardIO: {
          open: async (input) => {
            opened.push(input);
            return 'inbox-1';
          },
          expire: async (id) => {
            if (id) expired.push(id);
          },
        },
      }
    );

    const status = await orch.run();
    expect(status.phase).toBe('stage_awaiting_approval');
    expect(opened).toEqual([
      {
        taskId: 'stage-card-1',
        sessionId: 's-card-1',
        stageId: 'requirement',
        stageName: '需求分析',
      },
    ]);

    // 卡 ID 随 checkpoint 落盘（重启/启动扫描据此判定"可续跑"）
    const ck = await readPdcaCheckpoint('stage-card-1');
    const stages = ck?.stages as Array<{ approvalInboxId?: string }>;
    expect(stages[0]?.approvalInboxId).toBe('inbox-1');

    await orch.resumeAfterApproval();
    expect(expired).toEqual(['inbox-1']);
  });

  it('重启恢复：checkpoint 已带卡 ⇒ 不重复建卡（旧卡仍是可点入口）', async () => {
    await StageOrchestrator.create('stage-card-2', '开发结算模块', 's-card-2', {
      runStage: async () => ({ artifact: 'PRD', tokens: 1 }),
      cardIO: { open: async () => 'inbox-2', expire: async () => {} },
    }).run();

    const reopened: unknown[] = [];
    const restored = await StageOrchestrator.fromCheckpoint('stage-card-2', {
      runStage: async () => ({ artifact: 'PRD', tokens: 1 }),
      cardIO: {
        open: async (input) => {
          reopened.push(input);
          return 'inbox-dup';
        },
        expire: async () => {},
      },
    });
    await restored!.run();

    expect(reopened).toEqual([]);
  });

  it('建卡失败（null）⇒ 阶段链照常停在审批门（退回旧行为，不阻断）', async () => {
    const orch = StageOrchestrator.create(
      'stage-card-3',
      '开发结算模块',
      's-card-3',
      {
        runStage: async () => ({ artifact: 'PRD', tokens: 1 }),
        cardIO: { open: async () => null, expire: async () => {} },
      }
    );

    const status = await orch.run();
    expect(status.phase).toBe('stage_awaiting_approval');
    const ck = await readPdcaCheckpoint('stage-card-3');
    const stages = ck?.stages as Array<{ approvalInboxId?: string }>;
    expect(stages[0]?.approvalInboxId).toBeUndefined();
  });
});

describe('MS5 — 端到端剧本（提需求→审批→设计→交付）', () => {
  it('完整剧本：requirement(PRD 审批) → design → delivery 清单 → 验收', async () => {
    const calls: string[] = [];
    const orch = StageOrchestrator.create(
      'ms5-e2e-1',
      '开发一个电商结算模块',
      's',
      deps(calls, 15),
      { budgetLimitTokens: 1000 },
      'req_ms5_e2e'
    );

    // ① 需求阶段：产出 PRD → 停在审批门（stage_awaiting_approval）
    const s1 = await orch.run();
    expect(s1.phase).toBe('stage_awaiting_approval');
    expect(calls).toEqual(['requirement']);
    expect(s1.stages.find((x) => x.id === 'requirement')?.artifact).toBe(
      '产物-requirement'
    );

    // ② 用户审批 → design（auto）→ delivery（合成）→ completed + 交付清单
    const s2 = await orch.resumeAfterApproval();
    expect(s2.phase).toBe('completed');
    expect(calls).toEqual(['requirement', 'design']);
    expect(s2.stages.every((x) => x.status === 'completed')).toBe(true);

    // ③ 交付清单：产物打包 + 总 tokens（15+15）+ 需求贯穿
    const manifest = s2.deliveryManifest!;
    expect(manifest.totalTokens).toBe(30);
    expect(manifest.artifacts['requirement']).toBe('产物-requirement');
    expect(manifest.artifacts['design']).toBe('产物-design');
    expect(manifest.requirementId).toBe('req_ms5_e2e');
    expect(manifest.acceptance).toBe('pending');

    // ④ 用户验收 → acceptance=accepted
    const s3 = await orch.markDeliveryAccepted();
    expect(s3.deliveryAccepted).toBe(true);
    expect(s3.deliveryManifest!.acceptance).toBe('accepted');
  });
});
