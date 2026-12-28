/**
 * stepExecution TAORLoop 执行分支（P3-3 #1824/#1823 自 stepExecution.ts 抽出）
 */
import {
  findMissingExpectedArtifacts,
  inspectArtifactRequirementScope,
} from './stepArtifacts.js';
import {
  AppError,
  ErrorCategory,
  ErrorSeverity,
  handleError,
} from '@openliri/infra/error';
import { createTAORLoopDeps } from '@modules/query';
import type { TAORLoop } from '@modules/query';
import {
  getToolRegistry,
  globalToolManager,
  findMissingRequiredParams,
  // F5（2026-11-22）：LRO 直调 `tool.execute` 的路径补齐统一超时 + 取消
  runWithToolDeadline,
} from '../../tools/index.js';
import type { Tool, ToolUseContext } from '../../tools/types/Tool.js';
import { emitPdcaLiveEvent } from '../PdcaLiveEvents';
import { taskOrchestrator } from '../TaskOrchestrator';
import type { Plan, PlanStep } from '../TaskOrchestrator';
import { EXECUTOR_ROLE, normalizeExecutorResult } from './contracts.js';
import type { ExecutorFn, TaskMessage } from './contracts.js';
import { isWorkspaceEmpty, roleToolNames } from './plannerSupport.js';
import { isNonConvergedTermination } from './pureDecisions.js';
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
import { findWorkspaceEscape } from '@openliri/infra/utils/toolContract';
import {
  describeMissingRequiredParams,
  stripArgParseErrorKey,
} from '@openliri/infra/utils/toolContract/argParseError';
import {
  blockedReplayResult,
  findBlockedReplay,
  type BlockedCommandCandidateInput,
  type BlockedCommandEntry,
  type BlockedCommandProbeInput,
} from './blockedCommandLedger.js';
import { authorizeLroToolCall } from './toolAuthorization.js';
import {
  rememberRepeatedRead,
  takeRepeatedReadForTool,
} from './repeatedReads.js';
import type { RepeatedReadCache } from './repeatedReads.js';
import { summarizeTaskMessageContent } from './stepExecutionSupport';
import type {
  StepExecutionDeps,
  StepExecutionStats,
  ToolCallOutcome,
} from './stepExecutionSupport';
import {
  runAuthorizedToolCall,
  submitStepApprovalCards,
} from './stepExecutionTools';
import { getLogger } from '@openliri/infra/monitoring';
const logger = getLogger('tasks:longRunning');
export async function executeStepWithLoop(args: {
  step: PlanStep;
  plan: Plan;
  deps: StepExecutionDeps;
  loop: NonNullable<ReturnType<StepExecutionDeps['getSharedLoop']>>;
  execPrompt: string;
  releaseLoop?: () => void;
}): Promise<boolean> {
  const { step, plan, deps, loop, execPrompt, releaseLoop } = args;
  logger.info('[orchestrator] 进入 TAORLoop 分支（真实工具执行）', {
    taskId: deps.taskId,
    stepId: step.id,
    perStepInstance: deps.hasStepLoopFactory,
    toolNames: roleToolNames(EXECUTOR_ROLE),
  });
  let taorStart = 0;
  // P2-1（2026-11-04）：**每步汇总**口径 —— 逐次调用日志降 debug，
  // 步骤收尾时一次性上报本步计数（真机窗口 4 条逐次日志合计 47.1 MB / 148 k 条）。
  const stepStats: StepExecutionStats = {
    modelCalls: 0,
    modelTotalMs: 0,
    modelMaxMs: 0,
    /**
     * 2026-11-08（真机 `pdca_mw7rsd9j`）：本步**真实** token 消耗（各轮 input+output 累计）。
     * 0 = 执行器未回传 usage（如自定义执行器）⇒ 任务级统计回退 TAORLoop 的预算占用。
     */
    usageTokens: 0,
    toolRounds: 0,
    toolTotalMs: 0,
    slowestToolMs: 0,
    slowestToolName: '',
  };
  /** PR-5：跨轮累计的工具结果（含入参），供结构化总结与审批卡提交 */
  const executedToolResults: Array<{
    toolCallId?: string;
    toolName?: string;
    arguments?: Record<string, unknown>;
    result?: unknown;
    error?: unknown;
  }> = [];
  try {
    const isolation = deps.isolation;
    const executor = deps.executor;
    const taskId = deps.taskId;
    (loop as any).config.sessionId = deps.taskId;
    const persistedMessages: any[] = [];
    let lastMessagesSnapshot: any[] = [];
    const writtenPaths = new Set<string>();
    const readPaths = new Set<string>();
    let securitySteerCount = 0;
    const repeatedReads: RepeatedReadCache = new Map();
    const taorDeps = createTAORLoopDeps({
      callModel: async function* (msgs: any[], signal: AbortSignal) {
        const conversationContext = msgs
          .map((m) =>
            typeof m.content === 'string'
              ? `[${m.role}] ${m.content}`
              : `[${m.role}] ${JSON.stringify(m.content)}`
          )
          .join('\n\n');
        const callStart = Date.now();
        const rawResult = await executor({
          systemPrompt: EXECUTOR_ROLE.systemPrompt,
          userPrompt: execPrompt + '\n\n' + conversationContext,
          tools: roleToolNames(EXECUTOR_ROLE),
          taskType: EXECUTOR_ROLE.taskType,
          roleId: EXECUTOR_ROLE.roleId,
          isolation,
        });
        const result = normalizeExecutorResult(rawResult);
        const rawUsage =
          typeof rawResult === 'object'
            ? (rawResult.usage as Record<string, number> | undefined)
            : undefined;
        const promptTokens =
          Number(rawUsage?.prompt_tokens ?? rawUsage?.inputTokens ?? 0) || 0;
        const completionTokens =
          Number(rawUsage?.completion_tokens ?? rawUsage?.outputTokens ?? 0) ||
          0;
        stepStats.usageTokens += promptTokens + completionTokens;
        const callElapsed = Date.now() - callStart;
        stepStats.modelCalls += 1;
        stepStats.modelTotalMs += callElapsed;
        stepStats.modelMaxMs = Math.max(stepStats.modelMaxMs, callElapsed);
        logger.debug('[orchestrator] callModel 完成', {
          taskId,
          stepId: step.id,
          elapsedMs: callElapsed,
          resultLength: result.content.length,
          toolCallCount: result.toolCalls.length,
          msgCount: msgs.length,
        });
        if (result.content) {
          yield { type: 'text', content: result.content };
        }
        for (const tc of result.toolCalls) {
          yield { type: 'tool_call', toolCall: tc };
        }
        if (promptTokens > 0) {
          yield { type: 'usage', usage: { prompt_tokens: promptTokens } };
        }
        yield { type: 'done' };
      },
      executeTools: async (
        toolCalls: Array<{
          id: string;
          name: string;
          arguments: Record<string, unknown>;
        }>,
        _signal: AbortSignal
      ) => {
        const toolContext = deps.createToolContext();
        const executeToolsStart = Date.now();
        const results: ToolCallOutcome[] = [];
        /** 本轮被安全策略拦截的工具名（用于事后注入改道 steering） */
        const blockedBySecurity: string[] = [];
        stepStats.toolRounds += 1;
        logger.debug('[orchestrator] executeTools 开始执行', {
          taskId: deps.taskId,
          stepId: step.id,
          toolCount: toolCalls.length,
          toolNames: toolCalls.map((tc) => tc.name),
        });
        for (const tc of toolCalls) {
          const toolStart = Date.now();
          try {
            const replay = deps.blockedCommands?.find({
              toolName: tc.name,
              args: tc.arguments,
              cwd: deps.isolation.workspace,
            });
            if (replay) {
              results.push(blockedReplayResult(replay, tc));
              blockedBySecurity.push(tc.name);
              logger.warn('[orchestrator] 阻塞命令短路（不重放）', {
                taskId: deps.taskId,
                stepId: step.id,
                toolName: tc.name,
                toolCallId: tc.id,
                reason: replay.reason,
                recordedAt: replay.recordedAt,
                cwd: replay.cwd,
              });
              continue;
            }
            // （`calendar:add`）；`getTool()` 内置别名解析（注册期为非 wire 安全名
            // 自动登记 wire 别名），故必须经注册表而非直接比对 `tool.name`。
            const tool = getToolRegistry().getTool(tc.name);
            if (!tool) {
              logger.warn('[orchestrator] 工具未注册', {
                taskId: deps.taskId,
                stepId: step.id,
                toolName: tc.name,
                toolCallId: tc.id,
                registeredTools: globalToolManager
                  .getAllTools()
                  .map((t) => t.name),
              });
              results.push({
                toolCallId: tc.id,
                toolName: tc.name,
                error: `工具未注册: ${tc.name}`,
              });
              continue;
            }
            // U-03b / U-09（2026-10-17）：工具路径入参必须落在 LRO 隔离工作区内；
            // 越界（绝对路径或 `../`）直接拒绝，避免读系统目录/写项目根。
            const escape = findWorkspaceEscape(
              deps.isolation.workspace,
              tc.arguments
            );
            if (escape) {
              logger.warn('[orchestrator] 工具路径越界，已拒绝执行', {
                taskId: deps.taskId,
                stepId: step.id,
                toolName: tc.name,
                argKey: escape.key,
                argValue: escape.value,
                resolved: escape.resolved,
                workspace: deps.isolation.workspace,
              });
              results.push({
                toolCallId: tc.id,
                toolName: tc.name,
                error:
                  `路径越界：${escape.key}=${escape.value} 不在任务工作区内；` +
                  `本任务工作区根目录：${deps.isolation.workspace}。` +
                  '请改用**相对该目录**的路径（如 output/report.md）后重试，不要传仓库根或其它绝对路径。',
                metadata: { reason: 'workspace_escape_blocked' },
              });
              continue;
            }
            // 2026-10-22：必填参数前置校验（与主聊天链 `ToolExecutor.validateInput` 共用同一实现）。
            // 此前本链**直接** `tool.execute()` 绕过校验 ⇒ 参数缺失时工具内部裸抛运行时错误
            // （实测：`file_write` → `The "path" property must be of type string, got undefined`），
            // 模型既不知道缺哪个参数，错误还被下面记成「工具执行成功」。
            const missingParams = findMissingRequiredParams(
              tool.params,
              tc.arguments
            );
            if (missingParams.length > 0) {
              // 2026-10-31：与主聊天链（`ToolRegistry` / `ToolManager`）共用同一缺参文案。
              // 此前本链自行拼文案 ⇒ ① `receivedKeys` 把**保留键** `__liri_args_parse_error__`
              // 当成"模型传的参数名"回显；② 真机 2026-10-31 07:19:33Z 实测 `file_edit`
              // 参数 JSON 被截断（`receivedKeys:["__liri_args_parse_error__"]`），模型只收到
              // 通用「若参数为空，多为参数 JSON 非法」⇒ 原样重试同一调用直至验收失败。
              const detail = describeMissingRequiredParams(
                tc.arguments,
                missingParams,
                tool.params.map((p) => p.name)
              );
              logger.warn('[orchestrator] 工具缺少必填参数，已拒绝执行', {
                taskId: deps.taskId,
                stepId: step.id,
                toolName: tc.name,
                toolCallId: tc.id,
                missingParams,
                receivedKeys: detail.receivedKeys,
                ...(detail.parseErr
                  ? {
                      argsParseFailed: true,
                      argsRawLength: detail.parseErr.rawLength,
                    }
                  : {}),
              });
              results.push({
                toolCallId: tc.id,
                toolName: tc.name,
                error: detail.error,
              });
              continue;
            }
            // 2026-11-10：单步内「同参只读调用」短路 —— 真机 `pdca_mw8uz6mf` 第 3 步为列出
            // 2 个文件重复 `glob` ×11 + `file_read` ×6（19 次 / 约 127k tokens）。只对只读工具
            // 生效（命令类与写类除外），写调用会清空本步缓存；连续短路 2 次后强制真实执行。
            const repeated = takeRepeatedReadForTool(
              tc,
              tool.isReadOnly?.bind(tool),
              repeatedReads
            );
            const readOnlyCall = repeated.readOnly;
            if (repeated.shortCircuit) {
              logger.info('[orchestrator] 同参只读调用短路（本步内已执行）', {
                taskId: deps.taskId,
                stepId: step.id,
                toolName: tc.name,
                toolCallId: tc.id,
              });
              results.push(repeated.shortCircuit);
              continue;
            }
            // 2026-11-09（真机：会话「全自动」下长程任务仍弹命令审批）：本链此前**完全绕过
            // 权限层**（仅做越界/缺参校验后直接 `tool.execute()`）⇒ 会话 `permission_mode`
            // 在长程任务里从未生效。现与聊天链同源（`authorizeToolCall`）判定：
            // - deny ⇒ 不执行，把拒绝原因交回模型（可换合法做法）；
            // - ask  ⇒ **不执行本次调用**（P1-6，2026-11-11：此前"不阻断"⇒ 非 bash 工具可在
            //   未获批时写盘；与 `authorizeToolCall`「ask ⇒ 不得执行」契约矛盾）。审批卡仍由
            //   权限层提交，批准后重试该步骤即命中放行缓存；
            // - allow ⇒ 执行，并把「权限层已自动放行」写进 `policyContext`，
            //   供 bash 安全闸跳过 **ask 级**拦截（危险命令/路径/沙箱等硬拦截照旧）。
            const auth = await authorizeLroToolCall({
              taskId: deps.taskId,
              sessionId: deps.getSessionId(),
              workspacePath: deps.isolation.workspace,
              toolName: tc.name,
              args: tc.arguments,
            });
            if (auth?.kind === 'deny') {
              logger.warn('[orchestrator] 工具权限拒绝，已阻止执行', {
                taskId: deps.taskId,
                stepId: step.id,
                toolName: tc.name,
                toolCallId: tc.id,
                reason: auth.reason,
              });
              results.push({
                toolCallId: tc.id,
                toolName: tc.name,
                error: `权限拒绝：${auth.reason ?? '该工具调用不在当前权限允许范围内'}`,
              });
              continue;
            }
            if (auth?.kind === 'ask') {
              logger.info(
                '[orchestrator] 工具调用需人工确认（本次不执行，等待批准后重试）',
                {
                  taskId: deps.taskId,
                  stepId: step.id,
                  toolName: tc.name,
                  toolCallId: tc.id,
                  reason: auth.reason,
                  permissionMode: auth.permissionMode,
                }
              );
              results.push({
                toolCallId: tc.id,
                toolName: tc.name,
                error: `需要人工审批：${auth.reason ?? '等待批准'}（批准后重试该步骤）`,
              });
              continue;
            }
            // 显式写 false 防「上一次调用自动放行」串用；仅 allow+autoApproved 才置 true
            const policyNow = toolContext.policyContext ?? {};
            const callContext: ToolUseContext =
              auth?.kind === 'allow' && auth.autoApproved
                ? {
                    ...toolContext,
                    policyContext: {
                      ...policyNow,
                      autoApproved: true,
                      ...(auth.permissionMode
                        ? { permissionMode: auth.permissionMode }
                        : {}),
                    },
                  }
                : {
                    ...toolContext,
                    policyContext: { ...policyNow, autoApproved: false },
                  };
            const executed = await runAuthorizedToolCall({
              tc,
              tool,
              callContext,
              readOnlyCall,
              toolStart,
              deps,
              step,
              stepStats,
              writtenPaths,
              readPaths,
              repeatedReads,
            });
            if (executed.securityBlocked) blockedBySecurity.push(tc.name);
            results.push(executed.outcome);
          } catch (e) {
            // 执行异常 ⇒ 世界状态未知，本步缓存整体失效（只损失优化，不冒险复用）
            repeatedReads.clear();
            const elapsed = Date.now() - toolStart;
            stepStats.toolTotalMs += elapsed;
            if (elapsed > stepStats.slowestToolMs) {
              stepStats.slowestToolMs = elapsed;
              stepStats.slowestToolName = tc.name;
            }
            await handleError(e, {
              module: 'tasks:longRunning',
              action: 'executeTools',
              context: {
                toolName: tc.name,
                stepId: step.id,
                toolCallId: tc.id,
                elapsedMs: elapsed,
              },
            });
            results.push({
              toolCallId: tc.id,
              toolName: tc.name,
              error: String(e),
            });
          }
        }
        // P2-1（2026-11-04）：逐轮汇总降 debug —— 每步汇总见「TAORLoop 步骤收尾」。
        logger.debug('[orchestrator] executeTools 执行完毕', {
          taskId: deps.taskId,
          stepId: step.id,
          total: results.length,
          success: results.filter((r) => !r.error).length,
          failed: results.filter((r) => r.error).length,
          failedNames: results.filter((r) => r.error).map((r) => r.toolName),
          totalElapsedMs: Date.now() - executeToolsStart,
        });
        // 2026-10-08（steering · 机械改道）：有调用被安全策略拦截 ⇒ **不中断**当前步，
        // 只向循环队列注入一条改道指令，令模型**下一轮**改用专用工具（拦截本身已硬拒、
        // 没有任何副作用被执行）。上限 `MAX_SECURITY_STEERS_PER_STEP` 防 runaway。
        if (
          blockedBySecurity.length > 0 &&
          securitySteerCount < MAX_SECURITY_STEERS_PER_STEP
        ) {
          securitySteerCount++;
          loop.injectSteering(
            buildSecuritySteeringMessage(blockedBySecurity),
            'orchestrator'
          );
          logger.warn(
            '[orchestrator] 工具调用被安全策略拦截 ⇒ 注入 steering 令其改道',
            {
              taskId: deps.taskId,
              stepId: step.id,
              blocked: [...new Set(blockedBySecurity)],
              steerCount: securitySteerCount,
              maxSteers: MAX_SECURITY_STEERS_PER_STEP,
            }
          );
        }
        // PR-5：把本轮结果并入**跨轮**累计（带原始入参，供结构化总结与审批卡指纹）
        for (const r of results) {
          const call = toolCalls.find((tc) => tc.id === r.toolCallId);
          executedToolResults.push({
            ...r,
            ...(call ? { arguments: call.arguments } : {}),
          });
        }
        return results;
      },
      persistMessages: async (msgs: any[], _signal?: AbortSignal) => {
        // 缓存消息到内存，PDCA 完成后统一持久化
        persistedMessages.push(...msgs);
        lastMessagesSnapshot = msgs;
      },
    });
    const messages: any[] = [{ role: 'user', content: execPrompt }];
    taorStart = Date.now();
    const result = await loop.runCollect({
      messages: messages as never,
      deps: taorDeps,
    } as never);
    const taorElapsed = Date.now() - taorStart;
    // S2（2026-08-13）：累计 TAORLoop token，阶段边界结算落库 goal_metrics
    // 1-1d（2026-09-03）：每步独立记账（跨 retry 累计）+ 聚合单值双写。
    // 并发安全依据：本结算点为无 await 的同步语句，事件循环下 += 不丢更新；
    // stepDurations[].tokens 提供 per-step 明细，供审计/评估集聚合校验。
    // 2026-11-08（真机 `pdca_mw7rsd9j`）：优先用**真实用量累计**（`stepStats.usageTokens`）；
    // 无 usage（自定义执行器）⇒ 回退 TAORLoop 的预算占用量（`result.totalTokens`）。
    const stepTokens =
      stepStats.usageTokens > 0 ? stepStats.usageTokens : result.totalTokens;
    deps.addTotalTokens(stepTokens);
    const stepTok = deps.stepDurations.get(step.id);
    if (stepTok) {
      stepTok.tokens = (stepTok.tokens ?? 0) + stepTokens;
    }
    // 2026-10-08（机械保障 · 写后读回）：提示词层引导**不可靠** —— 真机实测执行器常漏做
    // 读回，审查（正确地）判"验收标准未被实际验证"⇒ 步骤 failed。此处由编排器**机械补做**：
    // 对本步成功写入、但本步内未被读回的产物，各补一次**只读**的读回并原样并入步骤证据
    // （明确标注"编排器补做"，不冒充模型行为）。
    const readBackEvidence = await deps.readBackWrittenArtifacts(
      writtenPaths,
      readPaths
    );
    // P0-C 残留（2026-12-07）：产物正文写入后的**二次作用域校验**。
    // 规划期只校验计划文本；执行期模型仍可能把无关 req_* 写进产物正文
    // ⇒ 此处回读本步写入的文件，命中越界编号即 fail-closed（不记完成）。
    const artifactScopeViolations = await inspectArtifactRequirementScope(
      { taskId: deps.taskId, createToolContext: deps.createToolContext },
      writtenPaths,
      plan.description
    );
    // PR-5（2026-10-23）：把本步工具调用汇总为**结构化清单**（成功/失败/拦截/待审批），
    // 并把关键失败行前置进证据（不参与 12×800 窗口截断）。
    const toolOutcomes = summarizeToolOutcomes(executedToolResults);
    const criticalEvidence = buildCriticalOutcomeEvidence(toolOutcomes);
    // PR-5：LRO 直调绕过了权限层 ⇒ 工具自述"需要审批"时**没有任何卡片**可批。
    // 此处补提交 Inbox 卡片（元数据带 pdcaTaskId，批准后回到 `resumeAfterApproval`）。
    await submitStepApprovalCards({
      taskId: deps.taskId,
      sessionId: deps.getSessionId() ?? deps.taskId,
      stepId: step.id,
      executed: executedToolResults,
      summary: toolOutcomes,
    });
    // 执行证据（助手文本 + 工具结果）—— Reviewer 的唯一"实际输出"输入，
    // 只写循环统计会让审查必然判"无证据"（见 buildTaorStepResult 注释）
    const artifactScopeEvidence =
      artifactScopeViolations.length === 0
        ? ''
        : '\n【产物作用域校验】\n' +
          artifactScopeViolations
            .map(
              (v) =>
                `- ${v.filePath}：引用了当前需求之外的编号 ${v.foreignRequirementIds.join('、')}`
            )
            .join('\n');
    const stepEvidence =
      buildTaorStepResult(
        lastMessagesSnapshot,
        {
          turns: result.turnCount,
          tokens: stepTokens,
          elapsedMs: taorElapsed,
        },
        criticalEvidence
      ) +
      // 2026-11-08（真机 `pdca_mw70c49j`）：把本次调用的**入参（命令原文）**并入证据 ——
      // 只给结果时审查员无法核验"命令原样执行"，会为此反复 retry。
      buildToolCallEvidence(executedToolResults) +
      readBackEvidence +
      artifactScopeEvidence;
    const terminationReason = result.terminationReason;
    // 2026-12-05（LRO-12 reopen 条件）：文本交付证据 —— 正常收尾、本步零工具调用、
    // 且有非空最终答复。分析/写作类步骤天然不写文件，需要它把进度从产物门后放出来；
    // 纯自述完成（无工具、无答复）不满足 ⇒ 产物门语义不放松。
    const textDeliverable =
      terminationReason === 'completed' &&
      toolOutcomes.total === 0 &&
      loop.getLastAssistantText().trim().length > 0;
    // P0-1（2026-12-08）：计划**声明**的产物必须真的落盘，才允许标记完成。
    // 修复"摘要声称产出 / 实际文件不存在 / 仍报完成"（真机 `session_mxene16h360a2fef4b`）。
    const missingExpectedArtifacts = findMissingExpectedArtifacts(
      step.expectedArtifacts,
      deps.isolation.workspace
    );
    // 2026-12-11（INV-EC-O2）：本步**最终结局**在下面的分支链里一次判定，日志与实时事件
    // 复用它 —— 此前两处各自按 `isNonConvergedTermination` 重新推导，漏掉了
    // `awaiting_approval` / `ARTIFACT_MISSING` / `ARTIFACT_SCOPE_VIOLATION` 三类
    // ⇒ 计划步已落 failed（或暂停），`pdca:stage:phase` 却报 `completed`（用户/看板看到假完成）。
    let stepOutcome: {
      eventStatus: 'completed' | 'failed';
      logStatus: string;
      message?: string;
    } = { eventStatus: 'completed', logStatus: 'completed' };
    if (terminationReason === 'awaiting_approval') {
      // 2026-11-06（审批根因簇 P0-2）：TAOR 遇"工具已提交审批"即收尾 ⇒ 本步是**暂停**，
      // 不是"预算内未收敛"，更不是完成。批准后由 resumeStream 续跑；
      // 此处如实落 failed（不计完成），避免 review/目标门把暂停当成就绪。
      stepOutcome = {
        eventStatus: 'failed',
        logStatus: 'paused(awaiting_approval)',
        message: '步骤因工具审批暂停，批准后会自动续跑',
      };
      taskOrchestrator.markStepFailed(
        step.id,
        `[AWAITING_APPROVAL] 步骤因工具审批暂停，批准后会自动续跑（turns=${result.turnCount}）`,
        {
          partialOutput: stepEvidence,
          terminationReason,
          toolOutcomes,
        }
      );
    } else if (isNonConvergedTermination(terminationReason)) {
      // U-02（2026-10-19）：预算耗尽但未收敛 ⇒ **不得**记为 completed。
      // 原实现无条件 markStepCompleted ⇒ review 只审 completed 步骤、目标门也可能
      // 看到"步骤全过"而形成假完成。改落 failed 并保留终止原因（resume 扩容续跑据此选候选）。
      stepOutcome = {
        eventStatus: 'failed',
        logStatus: 'failed(non_converged)',
      };
      taskOrchestrator.markStepFailed(
        step.id,
        `[NON_CONVERGED:${terminationReason}] 步骤未在预算内收敛（turns=${result.turnCount}）`,
        {
          partialOutput: stepEvidence,
          terminationReason,
          toolOutcomes,
        }
      );
    } else if (artifactScopeViolations.length > 0) {
      // P0-C 残留（2026-12-07）：产物正文引用了当前需求之外的 req_* ⇒ fail-closed。
      // 记 failed（不记完成），审查/决策可据此重试；证据里已列明违规文件与编号。
      stepOutcome = {
        eventStatus: 'failed',
        logStatus: 'failed(artifact_scope_violation)',
      };
      taskOrchestrator.markStepFailed(
        step.id,
        `[ARTIFACT_SCOPE_VIOLATION] 产物引用了当前需求之外的编号：` +
          artifactScopeViolations
            .map(
              (v) => `${v.filePath}（${v.foreignRequirementIds.join('、')}）`
            )
            .join('；'),
        {
          partialOutput: stepEvidence,
          terminationReason,
          toolOutcomes,
        }
      );
    } else if (missingExpectedArtifacts.length > 0) {
      // P0-1（2026-12-08）：文本交付/工具跑完都不足以证明"计划承诺的产物已存在"。
      // fail-closed 记 failed，让审查/重试/汇总看到真实缺口，而不是"打勾即完成"。
      stepOutcome = {
        eventStatus: 'failed',
        logStatus: 'failed(artifact_missing)',
      };
      const missingEvidence =
        `\n【声明产物缺失】\n` +
        missingExpectedArtifacts.map((p) => `- ${p}（不存在）`).join('\n');
      taskOrchestrator.markStepFailed(
        step.id,
        `[ARTIFACT_MISSING] 计划声明的产物未落盘：${missingExpectedArtifacts.join('、')}`,
        {
          partialOutput: stepEvidence + missingEvidence,
          terminationReason,
          toolOutcomes,
        }
      );
    } else {
      // 2026-11-08（真机 `pdca_mw6sfu1y`）：重试**不得覆盖**前一次尝试的成功证据 ——
      // 否则"上一次写出了产物、这一次空手"会让进度门看到零证据（completed 却报 67%）。
      const mergedOutcomes = mergeToolOutcomeSummaries(
        step.toolOutcomes,
        toolOutcomes
      );
      const mergedArtifacts = [
        ...new Set([...(step.artifacts ?? []), ...writtenPaths]),
      ];
      taskOrchestrator.markStepCompleted(step.id, stepEvidence, {
        // E1①（2026-09-05，方案甲）：终止原因透传落 PlanStep
        terminationReason,
        toolOutcomes: mergedOutcomes,
        // LRO-12（2026-10-26）：产物台账（**空数组也传**）⇒ 进度只由产物存在性推进；
        // 本步跑了但没写出任何文件时不推进进度，避免"步骤打勾即完成"的假进度
        artifacts: mergedArtifacts,
        // 2026-12-05：文本交付（无产物但确有最终答复）同样计入进度
        textDeliverable,
      });
    }
    await deps.persistCheckpoint(); // P0(M2)
    const log = (loop as any).getLastRunLog?.();
    const dur = deps.stepDurations.get(step.id);
    if (dur) dur.endMs = Date.now();
    const stepElapsed = dur && dur.endMs ? dur.endMs - dur.startMs : -1;
    logger.info('[orchestrator] TAORLoop 步骤收尾', {
      taskId: deps.taskId,
      stepId: step.id,
      // INV-EC-O2：结局由上面的分支链一次判定（日志/事件同源，不再各自推导）
      status: stepOutcome.logStatus,
      terminationReason,
      turns: result.turnCount,
      totalTokens: stepTokens,
      taorElapsedMs: taorElapsed,
      stepElapsedMs: stepElapsed,
      persistedMsgCount: persistedMessages.length,
      // P2-1（2026-11-04）：**每步汇总**（替代逐次 callModel / executeTools / 工具成功日志）
      modelCalls: stepStats.modelCalls,
      modelTotalMs: stepStats.modelTotalMs,
      modelMaxMs: stepStats.modelMaxMs,
      toolRounds: stepStats.toolRounds,
      toolTotalMs: stepStats.toolTotalMs,
      slowestTool: stepStats.slowestToolName
        ? `${stepStats.slowestToolName}:${stepStats.slowestToolMs}ms`
        : undefined,
      tools: {
        total: toolOutcomes.total,
        success: toolOutcomes.successCount,
        failed: toolOutcomes.failedCount,
        intercepted: toolOutcomes.securityIntercepted,
        pendingApproval: toolOutcomes.pendingApproval,
      },
      taorResult: log,
    });
    // OBS（M1b）：经典链步骤完成 → pdca:stage:phase（独立通道，非会话消息）
    void emitPdcaLiveEvent(
      'pdca:stage:phase',
      {
        taskId: deps.taskId,
        planId: deps.getPlanId() ?? undefined,
        sessionId: deps.getSessionId() ?? '',
      },
      {
        stage: 'execute',
        // INV-EC-O2：与计划步状态同源 —— 非收敛 / 产物缺失 / 产物越界 / 等待审批
        // 都不得在实时通道上报 completed（此前只有非收敛被识别）。
        status: stepOutcome.eventStatus,
        ...(stepOutcome.message ? { message: stepOutcome.message } : {}),
        stepId: step.id,
        // 2026-10-17：进度口径改为"真正 completed 的步骤数"（原用 stepDurations.size，
        // 该 Map 在步骤**开始**时写入 ⇒ 进度虚高）
        completedSteps: plan.steps.filter((s) => s.status === 'completed')
          .length,
        totalSteps: plan.steps.length,
        tokenCost: result.totalTokens,
        durationMs: taorElapsed,
        currentStep: step.description.slice(0, 80),
      }
    );
    // §5 P1: 消费死缓冲 — step 完成后批量回写（此前 persistedMessages 只 push 从未消费）
    if (persistedMessages.length > 0) {
      // #28（2026-10-30）：回写内容必须是**可读文本**。
      // 真机 144 条 assistant 消息正文是 `{"data":...,"success":false,...}` ——
      // 原实现对非字符串 content 直接 `JSON.stringify(...)`，把工具结果整包塞进正文，
      // 用户在气泡里看到原始 JSON。现：只回写叙述类消息（tool 消息已有真实工具块），
      // 对象内容只取可读字段（error/output/content/data/message），取不到就丢弃。
      const readable = persistedMessages
        .filter((m) => m.role !== 'tool')
        .map((m) => ({
          role: (m.role === 'user'
            ? 'user'
            : 'assistant') as TaskMessage['role'],
          content: summarizeTaskMessageContent(m.content),
        }))
        .filter((m) => m.content.trim().length > 0)
        .slice(-10);
      if (readable.length > 0) {
        deps.emitTaskMessage(readable);
      }
    }
    return true;
  } catch (e) {
    // PR3（#3）：中止引发 → 按 cancelled 收尾并终止该步骤（不再降级重试/告警）
    if (deps.isolation.abortController.signal.aborted) {
      logger.info('[orchestrator] TAOR 步骤因中止取消', {
        taskId: deps.taskId,
        stepId: step.id,
      });
      taskOrchestrator.markStepCancelled(step.id, '用户中止');
      await deps.persistCheckpoint();
      return true;
    }
    const taorElapsedOnFail = Date.now() - taorStart;
    await handleError(e, {
      module: 'tasks:longRunning',
      action: 'taorLoop_delegation',
      context: { stepId: step.id },
    });
    logger.warn('[orchestrator] TAORLoop 执行失败，降级到默认 executor', {
      taskId: deps.taskId,
      stepId: step.id,
      stepDesc: step.description.slice(0, 60),
      elapsedMs: taorElapsedOnFail,
      error: String(e),
      errorType: e instanceof Error ? e.constructor.name : typeof e,
    });
  } finally {
    // 本步 loop 已结束（成功/中止/降级）⇒ 从在飞集合移除，避免后续 abort 再打一次
    releaseLoop?.();
  }
  return false;
}
