/**
 * stepExecution 执行/审批工具函数（P3-3 #1824/#1823 自 stepExecution.ts 抽出）
 */
import { trackPlanWriteBeforeExecute } from './planWriteTracking.js';
import { isAbsolute, resolve } from 'node:path';
import { isCommandToolName } from '@openliri/infra/utils/toolContract/toolRoles';
import { buildRedactedInputPreview } from '@openliri/infra/security';
import {
  buildApprovalOptions,
  resolveRiskClass,
} from '@openliri/infra/permission';
import { validateToolOutputShape } from '@openliri/infra/utils/toolContract/outputSchemaValidation';
import {
  AppError,
  ErrorCategory,
  ErrorSeverity,
  handleError,
} from '@openliri/infra/error';
import type { TAORLoop } from '@modules/query';
import {
  getToolRegistry,
  globalToolManager,
  findMissingRequiredParams,
  // F5（2026-11-22）：LRO 直调 `tool.execute` 的路径补齐统一超时 + 取消
  runWithToolDeadline,
} from '../../tools/index.js';
import type { Tool, ToolUseContext } from '../../tools/types/Tool.js';
import { taskOrchestrator } from '../TaskOrchestrator';
import type { Plan, PlanStep } from '../TaskOrchestrator';
import { TaskStatus } from '../types';
import {
  DAILY_BUDGET_TERMINATION_REASON,
  budgetStopped,
} from './failureRecovery.js';
import {
  MAX_SECURITY_STEERS_PER_STEP,
  buildCriticalOutcomeEvidence,
  buildSecuritySteeringMessage,
  buildTaorStepResult,
  buildToolCallEvidence,
  classifyArtifactAccess,
  describeToolResultFailure,
  isPendingApproval,
  isSecurityIntercepted,
  mergeToolOutcomeSummaries,
  summarizeToolOutcomes,
} from './stepHelpers.js';
import {
  describeMissingRequiredParams,
  stripArgParseErrorKey,
} from '@openliri/infra/utils/toolContract/argParseError';
import {
  rememberRepeatedRead,
  takeRepeatedReadForTool,
} from './repeatedReads.js';
import type { RepeatedReadCache } from './repeatedReads.js';
import { getLogger } from '@openliri/infra/monitoring';

const logger = getLogger('tasks:longRunning');
import type {
  StepExecutionDeps,
  StepExecutionStats,
  ToolCallOutcome,
} from './stepExecutionSupport';

export async function handleDefaultExecutorFailure(
  e: unknown,
  step: PlanStep,
  deps: StepExecutionDeps
): Promise<void> {
  // PR3（#3）：中止引发 → 按 cancelled 收尾，不标 failed、不告警
  if (deps.isolation.abortController.signal.aborted) {
    logger.info('[orchestrator] executor 步骤因中止取消', {
      taskId: deps.taskId,
      stepId: step.id,
    });
    taskOrchestrator.markStepCancelled(step.id, '用户中止');
    await deps.persistCheckpoint();
    return;
  }
  const errMsg = e instanceof Error ? e.message : String(e);
  // B8（2026-11-09，设计稿 §5-3）：日预算闸门拒绝 ⇒ 放行前重试/重规划都不会通过，
  // 不进有界重试、不 escalate；如实落 failed 并让主循环立即收尾（终态回执标注预算原因）。
  if (e instanceof AppError && e.code === 'DAILY_BUDGET_EXCEEDED') {
    step.status = 'failed';
    step.terminationReason = DAILY_BUDGET_TERMINATION_REASON;
    step.error = errMsg;
    // 2026-11-10：失败步落终止原因（预算类有专用常量）
    taskOrchestrator.markStepFailed(step.id, errMsg, {
      terminationReason: DAILY_BUDGET_TERMINATION_REASON,
    });
    deps.recordLifecycle(
      'progress',
      TaskStatus.RUNNING,
      `Step stopped by daily budget: ${step.description}`
    );
    logger.warn('[orchestrator] 日预算耗尽，任务停止（不再重试）', {
      taskId: deps.taskId,
      stepId: step.id,
      error: errMsg.slice(0, 200),
    });
    await deps.persistCheckpoint();
    return;
  }
  const maxRetries = step.maxRetries ?? 3;
  if (step.retryCount < maxRetries) {
    // PR5（#5，2026-09-05）：执行级有界重试——瞬时工具/网络异常不直接终态 failed。
    // 复用 decide-retry 同一 retryCount 语义；重试在下一轮 executeAllSteps 中再次执行。
    step.status = 'pending';
    step.retryCount += 1;
    step.error = errMsg;
    deps.recordLifecycle(
      'progress',
      TaskStatus.RUNNING,
      `执行异常，重试 #${step.retryCount}/${maxRetries}: ${step.description}`
    );
    logger.info('[orchestrator] 步骤执行异常，进入有界重试', {
      taskId: deps.taskId,
      stepId: step.id,
      stepDesc: step.description.slice(0, 60),
      retryCount: step.retryCount,
      maxRetries,
      error: errMsg.slice(0, 200),
    });
    await deps.persistCheckpoint();
    return;
  }
  // 超限 → 升级 escalate（缺陷落 _lastEscalations → replan 通道；与 #5/#6 验收口径一致）
  step.status = 'failed';
  step.decision = 'escalate';
  step.error = `Exceeded max retries (${maxRetries}): ${errMsg}`;
  await deps.recordEscalation(step);
  await handleError(
    new AppError(
      step.error,
      ErrorCategory.EXECUTION,
      ErrorSeverity.HIGH,
      'PDCA_STEP_EXECUTION_EXHAUSTED',
      { taskId: deps.taskId, stepId: step.id, maxRetries }
    ),
    { module: 'tasks:longRunning', action: 'executor_exhausted' }
  );
  // 2026-11-10：无终止原因的失败步统一记 retry_exhausted（此处即重试耗尽路径）
  taskOrchestrator.markStepFailed(step.id, step.error, {
    terminationReason: step.terminationReason ?? 'retry_exhausted',
  });
  await deps.persistCheckpoint(); // P0(M2)
  // §5 P1: 失败也回写执行摘要
  deps.emitTaskMessage([
    {
      role: 'assistant',
      content: `[任务步骤失败] ${step.description} — ${step.error}`,
    },
  ]);
  const dur = deps.stepDurations.get(step.id);
  if (dur) dur.endMs = Date.now();

  deps.recordLifecycle(
    'progress',
    TaskStatus.RUNNING,
    `Step failed (escalated): ${step.description} — ${step.error}`
  );
}

/**
 * 把工具入参路径解析为**绝对路径**（相对路径以任务工作区为根，与工具 cwd 同源）。
 *
 * 回滚录制需要绝对路径（pre-image 备份 + 快照 manifest 都用它定位源文件）。
 */
export function toWorkspaceAbsolutePath(
  workspace: string,
  raw: string
): string {
  return isAbsolute(raw) ? raw : resolve(workspace, raw);
}

/**
 * P3-2（复杂度清理）：放行后的**真实执行 + 记账**（从 `executeTools` 内联回调原样外移）。
 *
 * 副作用顺序与文案逐字未变：执行 → 安全拦截台账（steering）→ 阻塞命令台账（续跑短路）→
 * 产物读写台账（写后读回补做）→ 耗时统计 → 结果级失败判定 → 同参只读缓存。
 * `toolStart` 由调用方传入：耗时仍自**本次调用入口**起算（含前置门耗时），口径不变。
 */
export async function runAuthorizedToolCall(args: {
  tc: { id: string; name: string; arguments: Record<string, unknown> };
  tool: Tool;
  callContext: ToolUseContext;
  readOnlyCall: boolean;
  toolStart: number;
  deps: StepExecutionDeps;
  step: PlanStep;
  stepStats: StepExecutionStats;
  writtenPaths: Set<string>;
  readPaths: Set<string>;
  repeatedReads: RepeatedReadCache;
}): Promise<{ outcome: ToolCallOutcome; securityBlocked: boolean }> {
  const { tc, tool, callContext, deps, step, stepStats } = args;
  // 2026-11-28：写类工具**执行前**记 pre-image（undo 的唯一内容来源）。
  // 本链直调 `tool.execute`，不经过 chat 的 `ToolExecutionService` ⇒ 必须显式补。
  // 判据与"产物读写台账"同源（`classifyArtifactAccess`），避免两处口径分裂。
  const access = classifyArtifactAccess(tc.name, tc.arguments);
  if (access?.kind === 'write') {
    await trackPlanWriteBeforeExecute({
      sessionId: deps.getSessionId(),
      path: toWorkspaceAbsolutePath(deps.isolation.workspace, access.path),
      toolName: tc.name,
      planId: deps.getPlanId(),
      stepId: step.id,
    });
  }
  // 保留键可能随合法参数一起出现（解析失败时携带诊断）⇒ 执行前剥除，不污染工具入参
  // F5（2026-11-22）：统一超时 + 取消（派生 controller 交给工具）
  const toolResult = await runWithToolDeadline(
    (controller) =>
      tool.execute(stripArgParseErrorKey(tc.arguments), {
        ...callContext,
        abortController: controller,
      }),
    {
      parentSignal: callContext.abortController?.signal,
      onTimeout: (timeoutMs) =>
        logger.warn('[orchestrator] 工具执行超时，已取消底层执行', {
          taskId: deps.taskId,
          toolName: tc.name,
          toolCallId: tc.id,
          timeoutMs,
        }),
    }
  );
  // P2-1（2026-11-22，G5）：出参契约校验（不阻断，仅标注）——本链路直调 `tool.execute`，
  // 此前完全不做 outputSchema 校验。
  const outputSchemaError = validateToolOutputShape(tool, toolResult);
  if (outputSchemaError) {
    logger.warn('[orchestrator] 工具出参不符合 outputSchema 声明（不阻断）', {
      taskId: deps.taskId,
      toolName: tc.name,
      toolCallId: tc.id,
      error: outputSchemaError,
    });
    toolResult.metadata = {
      ...(toolResult.metadata ?? {}),
      outputSchemaError,
    };
  }
  // 2026-10-08（steering）：被安全策略拦截的工具名先记账，本轮结束后统一注入改道指令。
  // 2026-11-08（真机 `pdca_mw6yabdj`）：**等人工审批 ≠ 硬拦截** —— ask 结果也带
  // `securityIntercepted`，若同样注入"立即改道"，用户批准的那条命令会被模型主动
  // 改写成等价写法（`-e` → `--eval`）⇒ 命中新指纹再弹一张卡（3 轮不收敛）。
  const securityBlocked =
    isSecurityIntercepted(toolResult) && !isPendingApproval(toolResult);
  // LRO-13：安全门硬拦截的命令入账（随 checkpoint 持久化）⇒ 续跑短路。
  // 记账门槛（只认 `metadata.securityIntercepted`、只认命令工具）在台账侧判定；
  // 普通工具报错不入账 —— 那不是"确定性撞墙"，重放有意义。
  if (deps.blockedCommands && isSecurityIntercepted(toolResult)) {
    deps.blockedCommands.record({
      toolName: tc.name,
      args: tc.arguments,
      cwd: deps.isolation.workspace,
      result: toolResult,
    });
  }
  // 2026-10-08（机械保障 · 写后读回）：登记本步的产物读写台账。
  // 仅在**调用未报错**时登记（失败调用不构成"已写入/已读回"）。
  {
    const tr = toolResult as
      | { success?: boolean; error?: string }
      | null
      | undefined;
    const ok = !!tr && tr.error === undefined && tr.success !== false;
    if (access && ok) {
      (access.kind === 'write' ? args.writtenPaths : args.readPaths).add(
        access.path
      );
    }
  }
  const elapsed = Date.now() - args.toolStart;
  stepStats.toolTotalMs += elapsed;
  if (elapsed > stepStats.slowestToolMs) {
    stepStats.slowestToolMs = elapsed;
    stepStats.slowestToolName = tc.name;
  }
  const resultPreview: string =
    typeof toolResult === 'string'
      ? (toolResult as string).slice(0, 100)
      : typeof toolResult === 'object' && toolResult !== null
        ? JSON.stringify(toolResult).slice(0, 100)
        : String(toolResult).slice(0, 100);
  // 2026-10-22：结果级失败（未抛错但自述失败）不得记为「成功」/计入 success——
  // 实测 file_write 的错误文案就以 `data` 返回，日志却写「工具执行成功」且 failed:0。
  const resultFailure = describeToolResultFailure(toolResult);
  if (resultFailure) {
    logger.warn('[orchestrator] 工具执行失败（结果级）', {
      taskId: deps.taskId,
      stepId: step.id,
      toolName: tc.name,
      toolCallId: tc.id,
      elapsedMs: elapsed,
      errorPreview: resultFailure.slice(0, 200),
      resultPreview,
    });
  } else {
    // P2-1（2026-11-04）：逐工具成功降 debug —— 每步汇总见「TAORLoop 步骤收尾」。
    logger.debug('[orchestrator] 工具执行成功', {
      taskId: deps.taskId,
      stepId: step.id,
      toolName: tc.name,
      toolCallId: tc.id,
      elapsedMs: elapsed,
      resultType: typeof toolResult,
      resultPreview,
    });
  }
  rememberRepeatedRead(
    tc,
    args.readOnlyCall,
    toolResult,
    resultFailure,
    args.repeatedReads
  );
  return {
    securityBlocked,
    outcome: {
      toolCallId: tc.id,
      toolName: tc.name,
      result: toolResult,
      ...(resultFailure ? { error: resultFailure } : {}),
    },
  };
}

/**
 * PR-5（2026-10-23）：为"工具要求人工审批"的调用补提交 Inbox 卡片。
 *
 * 为什么需要：LRO 步骤内的工具直调**绕过权限层**（任务启动即视为用户授权），
 * 但工具自身仍可能返回 `requireApproval`（bash AST 不确定 / media 删除等）。
 * 此前这样的调用没有任何卡片可批 ⇒ 审查门只能判"未产出" ⇒ retry/escalate。
 *
 * 元数据与 `PermissionChecker._submitToInbox` 同形（同指纹 hash ⇒ 批准后工具重发命中
 * 放行缓存），并额外带 `pdcaTaskId`：批准后由 `inboxApproval` 回到
 * `LongRunningTaskOrchestrator.resumeAfterApproval` 续跑挂起步骤。
 *
 * 失败仅告警（审批卡缺失不应让步骤执行本身崩掉）。
 */
export async function submitStepApprovalCards(args: {
  taskId: string;
  sessionId: string;
  stepId: string;
  executed: ReadonlyArray<{
    toolCallId?: string;
    toolName?: string;
    arguments?: Record<string, unknown>;
    result?: unknown;
  }>;
  summary: ReturnType<typeof summarizeToolOutcomes>;
}): Promise<void> {
  const pending = args.summary.outcomes.filter((o) => o.pendingApproval);
  if (pending.length === 0) return;
  try {
    const { inboxManager } =
      await import('@openliri/service/runtime/InboxManager');
    const {
      hashCommandForExecution,
      hashApprovalFingerprint,
      resolveApprovalFingerprint,
      previewApprovalFingerprint,
      findPendingApprovalId,
    } = await import('@openliri/infra/permission');

    /** 本次已建卡的工具名（同一步骤同一工具只建一张，见下方注释） */
    const alreadyCarded = new Set<string>();

    for (const outcome of pending) {
      // 2026-11-07 真机：步骤被 ask 拦下后模型会换着命令重试，旧实现给**每个不同命令**
      // 各建一张卡（真机一步 11 张）⇒ 同一工具本次只建第一张；步骤恢复后若仍用别的
      // 命令，会在下一轮重新建卡（不会永久丢失审批通道）。
      const toolName = outcome.toolName ?? '';
      if (alreadyCarded.has(toolName)) continue;
      alreadyCarded.add(toolName);
      const call = args.executed.find(
        (r) =>
          r.toolName === outcome.toolName &&
          (!outcome.toolCallId || r.toolCallId === outcome.toolCallId)
      );
      const input = call?.arguments ?? {};
      const fingerprint = resolveApprovalFingerprint(outcome.toolName, input);
      const command = typeof input.command === 'string' ? input.command : '';
      // 风险等级与选项集走 `@openliri/infra/permission` 的唯一实现（P0 三档 + EXTERNAL 收窄），
      // 避免 LRO 步骤卡与聊天侧审批卡再次漂移（真机 `pdca_mw7l43fu`：此前只有 approve_session）。
      const risk = resolveRiskClass(outcome.toolName, input);
      const options = buildApprovalOptions({
        toolName: outcome.toolName,
        command,
        risk,
      });
      // 2026-11-08（真机 `pdca_mw6mbd7w`）：**命令类工具的放行键是命令文本本身**
      // （`BashTool`/`PowerShellTool` 都按 `hashCommandForExecution(command)` 查缓存）。
      // 此前一律对 `fingerprint`（`bash:{"command":…}`）取 hash ⇒ 与执行端永不相等，
      // 用户批准后同一条命令仍被 ask（"批了不生效"）。
      const commandHash =
        isCommandToolName(outcome.toolName) && command.trim()
          ? hashCommandForExecution(command)
          : hashCommandForExecution(fingerprint);
      // 2026-11-08（真机 `pdca_mw6mktrf`）：**必须随卡带上工具自己给出的执行作用域**。
      // 执行端（`BashTool.resolveApprovalState`）查缓存时会传 `approvalScope`；放行记录若
      // 没有 `scopeDigest`（`scopeBound:false`），`isApproved` 按 fail-closed 判**不命中**
      // ⇒ 用户批准后同一条命令照样被 ask。作用域/快照由工具在 ask 结果里给出，此处照抄。
      const resultMeta = (
        call?.result as { metadata?: Record<string, unknown> } | undefined
      )?.metadata;
      const approvalScope = resultMeta?.approvalScope;
      const approvalSnapshot = resultMeta?.approvalSnapshot;

      const existingId = await findPendingApprovalId(inboxManager, {
        sessionId: args.sessionId,
        toolName: outcome.toolName,
        approvalHash: commandHash,
      });
      if (existingId) {
        logger.info('[orchestrator] 步骤审批卡已存在，复用', {
          taskId: args.taskId,
          stepId: args.stepId,
          toolName: outcome.toolName,
          inboxItemId: existingId,
        });
        continue;
      }

      await inboxManager.submit({
        sessionId: args.sessionId,
        type: 'approval',
        title: `工具审批: ${outcome.toolName}`,
        message: `工具 '${outcome.toolName}' 请求执行（PDCA 步骤）\n${
          command
            ? `命令: ${command}`
            : `参数: ${JSON.stringify(input).slice(0, 300)}`
        }`,
        options,
        offlineCapable: true,
        source: 'permission',
        metadata: {
          toolName: outcome.toolName,
          // 与聊天侧审批卡同口径（UI/审计可据此展示风险等级）
          risk,
          taskId: args.taskId,
          stepId: args.stepId,
          commandHash,
          approvalFingerprintHash: hashApprovalFingerprint(fingerprint),
          approvalFingerprintPreview: previewApprovalFingerprint(fingerprint),
          approvalScopeKind: 'once',
          command: command || undefined,
          inputPreview: buildRedactedInputPreview(input, 200),
          // 2026-11-08：作用域/快照随卡落库 —— 缺了会让批准记录 `scopeBound:false`，
          // 执行端按 fail-closed 判不命中（"批了不生效"）。
          ...(approvalScope ? { approvalScope } : {}),
          ...(approvalSnapshot ? { approvalSnapshot } : {}),
          // B0-3（2026-10-30）：补来源模块，避免 Inbox 记 `missing source reference`
          // 并把 LRO 步骤审批卡标记为孤儿（无法回连到步骤）。
          sourceModule: 'lro-step',
          /** PR-5：批准后由 inboxApproval 回到 PDCA（步骤级挂起恢复） */
          pdcaTaskId: args.taskId,
          ...(outcome.approvalReason
            ? { approvalReason: outcome.approvalReason }
            : {}),
        },
      });
      logger.info('[orchestrator] 已提交步骤审批卡', {
        taskId: args.taskId,
        stepId: args.stepId,
        toolName: outcome.toolName,
      });
    }
  } catch (e) {
    logger.warn('[orchestrator] 步骤审批卡提交失败（不阻塞步骤收尾）', {
      taskId: args.taskId,
      stepId: args.stepId,
      error: e instanceof Error ? e.message : String(e),
    });
  }
}
