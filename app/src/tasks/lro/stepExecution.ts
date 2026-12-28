// MIT License
// Copyright (c) 2026 190615273@qq.com

/**
 * stepExecution —— PDCA 单步执行主链（LRO 拆分批 U-22/S2b）
 *
 * **来源**：从 `LongRunningTaskOrchestrator.ts` 外移 `executeSingleStep`（562 行）。
 *
 * **职责（单一：执行一个 PlanStep 并落状态/证据/消息）**：
 *   ① TAORLoop 分支（真实工具执行 + 写后读回机械保障 + 安全拦截改道 steering）；
 *   ② 默认 executor 分支（无工具能力，仅有界重试 + 超限 escalate）；
 *   ③ 中止语义：按 cancelled 收尾，不重试、不告警。
 *
 * **行为等价**：执行提示词三段（步骤/验收/上次问题 + 三条硬约束）、日志文案与级别、
 * 工具安全语义（未注册 / 路径越界 / 安全拦截上限）、证据并入与升级路径**逐字未变**。
 */
import { yieldBatchToUserTurn } from './executeRoundGuards.js';
import type { TAORLoop } from '@modules/query';
import { taskOrchestrator } from '../TaskOrchestrator';
import type { Plan, PlanStep } from '../TaskOrchestrator';
import { TaskStatus } from '../types';
import { EXECUTOR_ROLE, normalizeExecutorResult } from './contracts.js';
import { isWorkspaceEmpty, roleToolNames } from './plannerSupport.js';
import {
  DAILY_BUDGET_TERMINATION_REASON,
  budgetStopped,
} from './failureRecovery.js';
import {
  summarizeTaskMessageContent,
  collectPredecessorFacts,
  buildStepExecutionPrompt,
} from './stepExecutionSupport';
import type { StepExecutionDeps } from './stepExecutionSupport';
import { handleDefaultExecutorFailure } from './stepExecutionTools';
import { executeStepWithLoop } from './stepExecutionLoop';
import { getLogger } from '@openliri/infra/monitoring';

const logger = getLogger('tasks:longRunning');

export type {
  StepExecutionDeps,
  PredecessorStepFacts,
} from './stepExecutionSupport';
export {
  TASK_MESSAGE_MAX_CHARS,
  summarizeTaskMessageContent,
  toReadableTaskContent,
} from './stepExecutionSupport';

export async function executeSingleStep(
  step: PlanStep,
  plan: Plan,
  deps: StepExecutionDeps
): Promise<void> {
  // B8（2026-11-09，设计稿 §5-3）：本轮日预算已耗尽 ⇒ 剩余步骤保持 pending（放行后可续跑），
  // 不再逐个撞闸门（每次撞都会落 failed，续跑就丢了候选）。
  if (budgetStopped(plan)) return;
  // P0-A 残留（2026-12-07）：同会话有用户回合在飞 ⇒ 本步开始前**让位**（不中止、不改计划
  // 状态；回合结束后自动继续）。中止 ⇒ 直接返回，由批次循环按 aborted 收尾。
  if (
    await yieldBatchToUserTurn(
      () => deps.isolation.abortController.signal.aborted,
      deps.getSessionId()
    )
  ) {
    return;
  }
  taskOrchestrator.markStepRunning(step.id);
  await deps.persistCheckpoint(); // P0(M2)：步骤状态变更即落盘
  deps.stepDurations.set(step.id, { startMs: Date.now() });
  deps.recordLifecycle(
    'progress',
    TaskStatus.RUNNING,
    `Executing step: ${step.description}`
  );

  logger.info('[orchestrator] executeSingleStep 开始', {
    taskId: deps.taskId,
    planId: plan.id,
    stepId: step.id,
    stepDesc: step.description.slice(0, 80),
    hasTAORLoop: !!deps.getSharedLoop(),
    hasAcceptanceCriteria: !!step.acceptanceCriteria,
    hasReviewResult: !!step.reviewResult,
    retryCount: step.retryCount,
    maxRetries: step.maxRetries,
  });

  if (step.retryCount > 0) {
    logger.info('[orchestrator] 执行重试步骤', {
      taskId: deps.taskId,
      stepId: step.id,
      retryCount: step.retryCount,
      maxRetries: step.maxRetries,
      hasReviewResult: !!step.reviewResult,
      reviewIssues: step.reviewResult?.issues
        ?.slice(0, 3)
        .map((i) => i.description),
    });
  }

  // 2026-11-19：带上 `dependsOn` 前驱的实际产出（无依赖 ⇒ 段落为空，提示词与此前逐字一致）
  const execPrompt = buildStepExecutionPrompt(
    step,
    deps.isolation.workspace,
    collectPredecessorFacts(step, plan.steps)
  );

  // Phase 2: 委托 TAORLoop 编排（统一编排已常驻；开关 ENABLE_LOOP_V8_PHASE2 已退役——L5 清理 2026-09-06）
  // D2（M3，2026-08-13）：优先每步独立实例（工厂注入，并行安全）；否则共享实例（串行）
  const sharedLoop = deps.getSharedLoop();
  const loop = deps.hasStepLoopFactory
    ? deps.createStepLoop(deps.taskId, {
        // S1/PR9 私有化：LRTO 步骤始终要全新私有实例（不进会话缓存）
        privateInstance: true,
        // S2/B（PR9）：扩容续跑乘子透传工厂（翻倍轮次预算）
        maxTurnsMultiplier:
          deps.stepTurnsMultiplier > 1 ? deps.stepTurnsMultiplier : undefined,
        // P1-1 补线：LRO 步骤的统一执行角色
        roleId: 'executor',
      })
    : sharedLoop;
  // S4（PR9）/ 2026-10-17：把在飞 loop 登记到宿主集合（任务中止时**逐个**级联 abort）。
  // 返回的 release 在本步收尾时移除登记，避免已完成的 loop 被后续 abort 再打一次。
  const releaseLoop = loop ? deps.registerStepLoop(loop) : undefined;
  if (loop) {
    const skipDefault = await executeStepWithLoop({
      step,
      plan,
      deps,
      loop,
      execPrompt,
      releaseLoop,
    });
    if (skipDefault) return;
  }

  // 默认路径：直接调用 executor
  logger.info('[orchestrator] 进入默认 executor 路径（纯 LLM 文本执行）', {
    taskId: deps.taskId,
    stepId: step.id,
    hasTAORLoop: !!deps.getSharedLoop(),
  });
  try {
    const executorStart = Date.now();
    const executed = normalizeExecutorResult(
      await deps.executor({
        systemPrompt: EXECUTOR_ROLE.systemPrompt,
        userPrompt: execPrompt,
        tools: roleToolNames(EXECUTOR_ROLE),
        taskType: EXECUTOR_ROLE.taskType,
        // P2-2：执行者角色的模型可由 agent_roles 覆盖
        roleId: EXECUTOR_ROLE.roleId,
        isolation: deps.isolation,
      })
    );
    // 本路径**无工具执行能力**（无 TAORLoop）：模型若仍请求了工具，如实告警而非静默丢弃
    // （2026-10-08：注册 `setStepLoopFactory` 后生产不再走此路径；仅启动早期/测试可达）
    if (executed.toolCalls.length > 0) {
      logger.warn(
        '[orchestrator] 无 TAORLoop ⇒ 步骤工具调用无法执行（已丢弃）',
        {
          taskId: deps.taskId,
          stepId: step.id,
          toolNames: executed.toolCalls.map((tc) => tc.name),
          hint: '未注册步骤 TAORLoop 工厂（setStepLoopFactory）',
        }
      );
    }
    const result = executed.content;
    const executorElapsed = Date.now() - executorStart;

    taskOrchestrator.markStepCompleted(step.id, result);
    await deps.persistCheckpoint(); // P0(M2)
    const dur = deps.stepDurations.get(step.id);
    if (dur) dur.endMs = Date.now();
    const stepElapsed = dur && dur.endMs ? dur.endMs - dur.startMs : -1;

    logger.info('[orchestrator] 默认 executor 步骤完成', {
      taskId: deps.taskId,
      stepId: step.id,
      executorElapsedMs: executorElapsed,
      stepElapsedMs: stepElapsed,
      resultLength: result.length,
    });

    // §5 P1: 默认路径从零建立消息记录（此前直接 executor 路径无任何消息回写）
    deps.emitTaskMessage([
      {
        role: 'assistant',
        content: `[任务步骤完成] ${step.description}\n${summarizeTaskMessageContent(result || '')}`,
      },
    ]);

    deps.recordLifecycle(
      'progress',
      TaskStatus.RUNNING,
      `Step completed: ${step.description}`
    );
  } catch (e) {
    await handleDefaultExecutorFailure(e, step, deps);
  }
}
