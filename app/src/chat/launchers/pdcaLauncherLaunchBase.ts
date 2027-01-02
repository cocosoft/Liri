// MIT License
// Copyright (c) 2026 190615273@qq.com

/**
 * PdcaLauncher 主启动流程基类（自 PdcaLauncher.ts 按职责拆分）。
 */

import { getLogger } from '@openliri/infra/monitoring';
import { handleError } from '@openliri/infra/error';
import { getOTelTracing } from '@openliri/infra/monitoring/otel';
import { resolveDataDir } from '@openliri/infra/environment';
import { getRuntimeConfig } from '@openliri/infra/config';
import { PlanDrivenLoop } from '@modules/tasks';
import { persistDemandDeliveryText } from '@modules/tasks';
import type {
  PlanDrivenLoopResult,
  PlanDrivenLoopConfig,
  // P3-2（2026-11-17）：进度回写外移后需要步骤进度类型
  PlanProgress,
  // P2（2026-11-04，方案 §3.3）：阶段链继承的任务策略快照类型
  TaskPolicySnapshot,
} from '@modules/tasks';
import type { AIProvider, ChatMessage, ToolDefinition } from '@modules/ai';
import { registerPlanLoop, unregisterPlanLoop } from '../planAbortRegistry.js';
import { createChatManagerTAORDeps } from '@modules/query';
import { buildPdcaPlanSource } from './planSource';
import {
  TURN_FINISH_REASONS,
  // P1-C1（2026-12-11）：收尾判定改走唯一判定点，不再自建映射
  decideTurnEnd,
  type TurnEndInfo,
  type TurnHandle,
} from '../services/turnRuntime';
import { TRANSIENT_AWAITING_APPROVAL } from '../services/ToolExecutionService';
import { pitfallRegistry } from '@modules/tasks';
import { runResearchOrchestration } from '@modules/query';
import type { ResearchCallModel } from '@modules/query';
import type { TAORLoop } from '@modules/query';
import type { ChatSession } from '@modules/session/types/session.js';
import { MessageService } from '../services/MessageService.js';
import { WorkItemStore } from '../../workspace/WorkItemStore.js';
import { createProjectStore } from '../../workspace/ProjectStore.js';
import { publishOrchestrationProjection } from '@openliri/infra/state/engine/orchestrationProjection';
import {
  getLoopRunStore,
  type LoopStopReason,
} from '@openliri/infra/system/loopRuns';
import { buildCompletionSummary, summarizeTaskOutput } from '@modules/tasks';
import {
  warnedNoParentExecution,
  looksLikeSerializedJson,
  type PdcaTerminalSnapshot,
  buildPdcaTerminalSnapshot,
  buildPdcaTurnEndInfo,
  type PdcaLauncherDeps,
  formatPdcaModeHint,
  formatPdcaTerminalNotice,
  planTerminalReason,
  recordPlanLoopRun,
  mapPlanLoopStopReason,
  buildPlanLoopTerminalPatch,
  buildPlanLoopTerminalNotice,
} from './pdcaLauncherHelpers';
import { PdcaLauncherHelpersBase } from './pdcaLauncherHelpersBase';
import { resolveSessionModel } from '../services/sessionModelResolution';

const logger = getLogger('chat:pdcaLauncher');

export abstract class PdcaLauncherLaunchBase extends PdcaLauncherHelpersBase {
  constructor(deps: PdcaLauncherDeps) {
    super(deps);
  }

  async launch(
    projectId: string,
    description: string,
    sessionId: string,
    userMessage?: string,
    /**
     * S3（P1-5 §5 S3）：快速路径分流决策（ChatManager._shouldUsePlanDrivenLoop 两层过滤后）
     * 未传入时回退 deps.enablePlanDrivenLoop 静态开关。
     */
    useFastPath?: boolean,
    /**
     * LRO-11（2026-10-26）：长任务信号升级 ⇒ 强制分解（压过消息长度门），
     * 并向用户回写一条"本次执行模式"的可见提示。
     *
     * B2（2026-11-09）：`demand` = 会话处于许愿式自主度 —— 阶段审批自动放行
     * （`StageOrchestrator.autoApproveStages`），子编排器执行"验收标准前置"校验。
     */
    opts?: {
      forceDecompose?: boolean;
      demand?: boolean;
      /** D3 二期：按既有计划续跑（系统级；缺省 ⇒ 既有行为） */
      resumePlanId?: string;
    }
  ): Promise<void> {
    const otel = getOTelTracing();
    const span = otel.startSpanSafe('chat:pdcaLaunch', {
      'session.id': sessionId,
      'project.id': projectId,
    });

    // S2：接管轮的回合归属 —— 本轮所有用户可见输出都落在自己的 turn 内
    // （编号 = 事件日志最大 turn + 1 ⇒ 天然晚于触发接管的注册回合）
    const turnHandle = this.deps.turnRuntime
      ? await this.deps.turnRuntime.begin(sessionId)
      : undefined;
    let turnEndInfo: TurnEndInfo = { finishReason: TURN_FINISH_REASONS.stop };

    try {
      // P0-E（2026-08-14）：PDCA 任务标识提前定义（两个路径共用），用于过程消息回写
      const taskId = `pdca_${Date.now().toString(36)}`;

      // RC-E（08-09）+ S3（2026-08-13）：PlanDrivenLoop 快速路径（两层分流由 ChatManager 决策）
      if (useFastPath ?? this.deps.enablePlanDrivenLoop) {
        try {
          const taorLoop = this.deps.taorLoopFactory(sessionId);
          // 会话模型必须随 TAOR 上下文下发：PDCA 接管轮此前固定传 undefined ⇒
          // 使用全局默认客户端（真机误用 Gemini 且无凭据，单次卡 63s）。
          const sessionModel = await resolveSessionModel(
            this.deps.sessionMap.get(sessionId)
          );
          // 2026-11-19（真机验证修复）：此前固定传 `[]` ⇒ 模型请求不带 tools ⇒ 步骤无工具可用
          // （表现为 blocked 或"伪造调用文本被当完成"）。改为与聊天发送路径同源的工具集。
          const taorContext = this.deps.buildTAORContext(
            sessionId,
            this.deps.getToolDefinitions?.(sessionId) ?? [],
            sessionModel ? { model: sessionModel } : undefined
          );
          const deps = createChatManagerTAORDeps(taorContext);
          // 进度回写（档位节流）整段外移为私有方法，P3-2（2026-11-17）：见
          // `_createStepProgressReporter`（节流状态由该方法闭包持有）。
          // 转正（2026-09-01）：注入任务分解 Provider——分解失败/未提供时 TaskDecomposer
          // 自动降级为简单分解（单子任务），不阻断 PlanDrivenLoop 路径
          const decomposerProvider =
            (await this.deps.getDecomposerProvider?.()) ?? undefined;
          const planLoopConfig: PlanDrivenLoopConfig = {
            taorLoop,
            // P0-1 真并行（2026-09-06）：注入每步独立 TAOR 实例工厂——无依赖步骤批次并行
            // 的前提（共享实例状态无法并发）；taorLoopFactory 未注入时 PDL 回退单实例串行
            taorLoopFactory: this.deps.taorLoopFactory,
            deps,
            sessionId,
            // P2-2（2026-11-06）：步骤 prompt 需要工作区路径（与工具 cwd 同源）
            workspacePath: this.deps.getSessionWorkspacePath?.(sessionId),
            // OBS/C3（2026-09-06）：注入任务/项目归属 → stage 事件携带 taskId，前端可定位 PdcaPipeline
            taskId,
            projectId,
            // Teamwork P2b（2026-09-06）：P0-2 预留 recordPitfall 空钩子接真——步骤终败落
            // pitfall 注册表（跨任务经验沉淀，P1-2）
            recordPitfall: (rec) => {
              pitfallRegistry.record({
                description: rec.description,
                error: rec.error,
                source: 'pdl',
                contextSig: rec.taskId,
              });
            },
            // Teamwork P2b（2026-09-06）：P1-2 读取注入点——decompose 首步前检索最近
            // pdl 失败经验注入 prompt（无记录则返回空，行为零变化）
            pitfallRetriever: () => {
              const hits = pitfallRegistry.queryRecent({
                source: 'pdl',
                limit: 2,
              });
              return hits.length === 0
                ? ''
                : hits
                    .map(
                      (h, i) =>
                        `- ${h.rawDescription}（${h.occurrenceCount} 次）：${h.error.slice(0, 150)}`
                    )
                    .join('\n');
            },
            enableAutoDecompose: true,
            decomposerProvider,
            // LRO-11（2026-10-26）：长任务信号压过长度门 + 把"本次执行模式"回写成
            // 一条用户可见消息（此前用户只能从 PDCA 徽标猜，看不出是不是单步直执行）。
            forceDecompose: opts?.forceDecompose,
            // P0-1 跟进（2026-11-10）：复杂度门只看**用户原话**（`message` 是"用户消息 +
            // 助手计划正文"的增强源，长度会把短目标顶过阈值 ⇒ 过度分解，真机 `pdca_mw9q1h08`）
            ...(userMessage ? { classificationSource: userMessage } : {}),
            // P0-1（2026-11-10，demand 准入门）：许愿式会话走 PDL 时，验收标准前置
            // 由分解结果承接（缺失即 `PLAN_CRITERIA_MISSING`，不再强制上阶段链）
            demand: opts?.demand === true,
            // D3 二期（2026-11-14）：按既有计划续跑（系统级）——传入后 PDL 采纳该计划，
            // 不再走复杂度门/分解/createPlan；缺省 ⇒ 既有行为
            ...(opts?.resumePlanId ? { resumePlanId: opts.resumePlanId } : {}),
            onModeDecided: (mode) => {
              this._persistModeHint(sessionId, taskId, mode);
            },
            onStepProgress: this._createStepProgressReporter(sessionId, taskId),
          };
          const planLoop = this.deps.planLoopFactory
            ? this.deps.planLoopFactory(planLoopConfig)
            : new PlanDrivenLoop(planLoopConfig);
          // P2-2（2026-11-06）：用户末条常是「按计划执行」这类短指令 —— 计划正文在
          // 助手消息里，必须一并交给分解器（原 `userMessage || description` 会整段丢弃）。
          const message = buildPdcaPlanSource(userMessage, description);
          if (userMessage && message !== userMessage) {
            logger.info('pdca:plan_source_enriched', {
              sessionId,
              userLength: userMessage.length,
              assistantLength: description.length,
              planSourceLength: message.length,
            });
          }
          // 4.0-2 N1（2026-09-04）：PDL 快速路径注册任务实体（checkpoint）——
          // /v1/pdca/list 权威源=checkpoint 目录 + 内存 orchestrator；此前 PDL 无实体，
          // 编排视图看不到快速路径运行。注册后单源可见（pdca:* 事件已双路发出）。
          const { writePdcaCheckpoint } =
            await import('../../tasks/PdcaWorkItemBridge');
          const startedAt = new Date().toISOString();
          await writePdcaCheckpoint(taskId, {
            taskId,
            phase: 'execute',
            status: 'running',
            sessionId,
            projectId,
            description: description.slice(0, 200),
            startedAt,
            // P0-1（2026-11-10）：demand 目标也可走 PDL 快路径 ⇒ 检查点自带自主度身份
            // （否则 `stats:demand` 指标 4 会把许愿式任务算成 interactive）
            ...(opts?.demand ? { demand: true } : {}),
          });
          // 2026-11-28：**计划执行轮**的文件回滚录制（整 run 一轮）。
          // 为什么整 run 一轮而不是每步一轮：`RollbackIntegration` 内含单个 tracker，
          // 而步骤批次是**并行**执行的（同会话多步并发）⇒ 共用 trackers 会互相 reset；
          // 每步各建一轮则轮号/快照归属都需再设计。整 run 一轮即可拿到 pre-image + 快照
          // （`/rewind` 按"计划开始前轮号"级联撤消），且与聊天轮互不影响。
          const fileRoundId = await this._beginPlanFileRound(sessionId);
          if (fileRoundId !== null) {
            logger.info('PDCA 计划轮开始录制', {
              sessionId,
              taskId,
              fileRoundId,
            });
          }
          const planLoopStartedAt = Date.now();
          try {
            // S3 前置（2026-09-05，4.0 审计 §9.8）：补齐 registerPlanLoop 调用点——
            // 此前 loopBySession 恒空，abortSessionPlans（req close → 会话中止）对
            // PDL 快路径为空操作；register 后 unregister 仍由下方 finally 兜底。
            registerPlanLoop(taskId, sessionId, planLoop);
            const result = await planLoop.run(message);
            // PR1（#1）：用户中止不抛错、run() 正常返回并携带 aborted 标志——
            // 据此写 'abort' 终态，禁止无条件标 completed（导出排查锚点，T0a 已复核）。
            const aborted = result.aborted === true;
            // PR8（#9）：预算耗尽（成本护栏中止）按 failed 收尾，不误标 completed
            const budgetExhausted = result.budgetExhausted === true;
            // P0-1（2026-11-10，真机 `pdca_mw9q1h08`）：有未达成步骤 / 因依赖阻断未执行的步骤
            // **同样不是完成** —— 此前无条件写 'completed'（真机 0/1 步完成却报 completed），
            // 既误导用户，也让 `stats:demand`（指标 4）把失败任务算成收敛。
            const incomplete =
              result.failedSteps > 0 || result.blockedSteps.length > 0;
            // 2026-11-13：等待工具审批是**暂停态**，既不是完成也不是失败
            const paused = result.pausedForApproval === true;
            // S2：本轮接管以什么语义收尾（等审批 ⇒ tool_use；中止 ⇒ canceled；其余 ⇒ stop）
            turnEndInfo = buildPdcaTurnEndInfo({ paused, aborted });
            // P1-1 补线（2026-12-04）：PDL 快速路径同样写 loop_runs（原仅 checkpoint）
            recordPlanLoopRun({
              taskId,
              sessionId,
              startedAt: planLoopStartedAt,
              stopReason: mapPlanLoopStopReason({
                paused,
                aborted,
                budgetExhausted,
                incomplete,
              }),
              metadata: {
                decomposed: result.decomposed,
                stepCount: result.stepCount,
                completedSteps: result.completedSteps,
                failedSteps: result.failedSteps,
                blockedSteps: result.blockedSteps.length,
                paused,
              },
            });
            await writePdcaCheckpoint(taskId, {
              taskId,
              // 相位 / 状态 / 三个时间戳的映射自本方法外移，P3-2（2026-11-17）
              ...buildPlanLoopTerminalPatch({
                paused,
                aborted,
                budgetExhausted,
                incomplete,
              }),
              sessionId,
              projectId,
              description: description.slice(0, 200),
              startedAt,
              stepCount: result.stepCount,
              completedSteps: result.completedSteps,
              failedSteps: result.failedSteps,
              // issue #2644：PDL 快速路径同样落入步骤快照，审批过期/重启后可续跑
              steps: result.planSteps ?? [],
              // P0-1：终态快照同样自描述（每份快照不依赖前一次合并写）
              ...(opts?.demand ? { demand: true } : {}),
            });
            logger.info('PlanDrivenLoop 执行完成', {
              sessionId,
              decomposed: result.decomposed,
              stepCount: result.stepCount,
              completedSteps: result.completedSteps,
              failedSteps: result.failedSteps,
              pausedForApproval: paused,
              totalDurationMs: result.totalDurationMs,
            });
            // 13-P1-1 Step 2（2026-10-06，`任务计划-20261004.md` §20.6）：**阻断结果回灌模型**。
            // 取证（F8）：被阻断步骤原先只落 plan 步 `cancelled` + SSE 广播（**用户**可见），
            // 模型侧完全不可见 ⇒ 模型无法据此重规划。此处改以助手消息**落盘**（复用既有
            // pdca-progress 通道）—— 落盘后即进入后续轮次的模型上下文（§1.6 模型可见 ⇔ 已落盘）。
            // 整段（含容错）自本方法外移，P3-2（2026-11-17）。
            this._persistBlockedStepsNotice(sessionId, taskId, result);
            // P0-5（2026-11-06）：终态回执放在**最后** —— P0-4 过滤任务步骤消息后，这是用户
            // 唯一能看到的「任务结束了、结果如何」的结论（步骤细节仍在编排面板）。
            // 回执文案的分流映射自本方法外移，P3-2（2026-11-17）
            const terminalText = buildPlanLoopTerminalNotice({
              paused,
              aborted,
              budgetExhausted,
              result,
            });
            this._persistTerminalNotice(
              sessionId,
              taskId,
              terminalText,
              buildPdcaTerminalSnapshot({
                paused,
                aborted,
                budgetExhausted,
                incomplete,
                stepCount: result.stepCount,
                completedSteps: result.completedSteps,
                failedSteps: result.failedSteps,
              })
            );
            // P0-1（2026-11-10）：demand 分流到 PDL 快路径后不再经过 LRO 回执 ⇒
            // B3 的 `artifacts/<taskId>/delivery.md` 在此补写（同一实现，单一口径）
            this._persistPlanLoopDemandDelivery({
              demand: opts?.demand,
              taskId,
              sessionId,
              paused,
              aborted,
              budgetExhausted,
              result,
              text: terminalText,
            });
          } catch (e) {
            // P1-1 补线（2026-12-04）：异常同样落台账（与正常终态互斥）
            recordPlanLoopRun({
              taskId,
              sessionId,
              startedAt: planLoopStartedAt,
              stopReason: 'loop_error',
              metadata: {
                error: (e instanceof Error ? e.message : String(e)).slice(
                  0,
                  200
                ),
              },
            });
            await writePdcaCheckpoint(taskId, {
              taskId,
              phase: 'execute',
              status: 'failed',
              sessionId,
              projectId,
              description: description.slice(0, 200),
              failedAt: new Date().toISOString(),
              startedAt,
            });
            handleError(e, {
              module: 'chat:manager',
              action: 'planDrivenLoop_execute',
              context: { sessionId },
            });
            // P0-5：失败也必须给用户一条可见结论（原先只写日志/检查点）
            const failedText = formatPdcaTerminalNotice({
              outcome: 'failed',
              completed: 0,
              total: 0,
              error: (e instanceof Error ? e.message : String(e)).slice(0, 160),
            });
            this._persistTerminalNotice(sessionId, taskId, failedText, {
              status: 'failed',
            });
            // S2：异常收尾必须如实标 error（不得记成正常完成）
            turnEndInfo = buildPdcaTurnEndInfo({
              failed: true,
              error: (e instanceof Error ? e.message : String(e)).slice(0, 160),
            });
            // P0-1（2026-11-10）：demand 失败同样留交付回执（与 LRO 的 abort/failed 同口径）
            if (opts?.demand) {
              persistDemandDeliveryText({
                taskId,
                sessionId,
                phase: 'failed',
                text: failedText,
              });
            }
          } finally {
            unregisterPlanLoop(taskId, planLoop);
            // 计划轮收尾（落快照 + 撤销登记）；内部失败只 warn，不影响任务结论
            await this._endPlanFileRound(sessionId, description);
          }
          return;
        } catch (err) {
          handleError(err, {
            module: 'chat:manager',
            action: 'planDrivenLoop_start',
            context: { sessionId },
          });
          // 回退到原有 PDCA 路径
        }
      }

      try {
        // 关联到项目 pdcaIds（父任务登记；阶段链 checkpoint 由 StageOrchestrator 持久化）
        try {
          const dataDir = resolveDataDir();
          const wiStore = new WorkItemStore(dataDir);
          const pjStore = createProjectStore(dataDir, wiStore);
          if (!pjStore.listPdcaIds(projectId).includes(taskId)) {
            pjStore.addPdca(projectId, taskId);
          }
        } catch {
          // @ignore-catch — 项目 PDCA 关联失败时跳过
          /* skip */
        }

        // D1（M7，2026-08-13）：隐性模式改按阶段策略——需求阶段产出 PRD 后 stage_approval
        // 审批，approve 才进设计（"先商量后执行"真正落地）。父 checkpoint 承载阶段链状态。
        const {
          StageOrchestrator,
          STAGE_STATUS_AWAITING_APPROVAL,
          buildStagePrompt,
          collectStageArtifact,
          readStageChildOutcome,
        } = await import('../../tasks/StageOrchestrator');
        const { getOrCreateOrchestrator } =
          await import('../../tasks/LongRunningTaskOrchestrator');

        // §5 P1: 任务消息回写原始对话会话
        const onTaskMessage = (
          sid: string,
          msgs: Array<{ role: string; content: string }>
        ) => {
          if (!this.deps.sessionMap.has(sid)) return;
          for (const m of msgs) {
            // #28（2026-10-30）：任务回写只承载**叙述文本**。
            // tool 消息已有真实工具块，不该再以 assistant 气泡出现；
            // 另外兜底拦掉"整包 JSON"（真机 144 条 `{"data":…}` 气泡的来源），
            // 避免上游任何一处仍在 JSON.stringify 工具结果时再次污染会话。
            if (m.role !== 'assistant') continue;
            if (looksLikeSerializedJson(m.content)) {
              logger.warn('任务消息回写跳过：正文疑似序列化 JSON', {
                sessionId: sid,
                taskId,
                preview: m.content.slice(0, 80),
              });
              continue;
            }
            this.deps.persistMessage(
              sid,
              this.deps.messageService.createAssistantMessage(m.content, {
                sessionId: sid,
                metadata: { taskId, isTaskMessage: true },
              })
            );
          }
        };

        // D3 消费（偏差 2 闭环）：从 RequirementTracker 查询该项目已注册需求，
        // 取最近一条 requirementId 关联到阶段链——ImplicitEngineHook 已注册
        // requirementId（requirements.json），此处让阶段链真正消费（prompt 注入
        // → 产物 → 交付清单全程携带，需求→产物证据可追溯）。
        let requirementId: string | undefined;
        try {
          const { createRequirementTracker } =
            await import('@modules/project/RequirementTracker');
          const reqs = createRequirementTracker(projectId).list();
          requirementId =
            reqs.length > 0 ? reqs[reqs.length - 1].id : undefined;
        } catch {
          // @ignore-catch — 无需求登记时不关联，阶段链正常运行
          /* 无需求登记时不关联（阶段链正常运行） */
        }

        // T2-8 / `✅-17`（2026-10-13，形态 A）：编排**入口**只读上报 `PREPARED`（**不**承载
        // "断言/锁定"裁决 —— 四原语严格只读）；并做**只读一致性观测**：原文的「断言父上下文已转入
        // PREPARED」降级为**观测不到活跃执行即一次性 warn 如实标注**（**绝不阻断**编排启动）。
        // 受 `STATE_PROJECTION_BROADCAST`（默认关）门控 ⇒ 关时零发布、零行为变更。
        publishOrchestrationProjection({
          primitive: 'PREPARED',
          sessionId,
          orchestrationId: taskId,
        });
        if (!warnedNoParentExecution.has(sessionId)) {
          try {
            const { getExecutionManager } =
              await import('@openliri/service/execution');
            if (!getExecutionManager().getBySession(sessionId)) {
              warnedNoParentExecution.add(sessionId);
              logger.warn(
                '编排入口未观测到父上下文活跃执行（只读观测，不阻断）',
                { sessionId, taskId }
              );
            }
          } catch (e) {
            // @ignore-catch — 只读观测失败绝不影响编排启动
            logger.debug('编排入口只读观测失败（忽略）', {
              sessionId,
              error: String(e),
            });
          }
        }

        // P2（2026-11-04，方案 §3.3）：阶段链共享的策略快照（首个阶段采样，后续继承）
        let chainPolicySnapshot: TaskPolicySnapshot | undefined;
        const stageOrch = StageOrchestrator.create(
          taskId,
          description,
          sessionId,
          {
            // P2（2026-11-04，方案 §3.3）：**阶段链只采样一次策略快照**，后续阶段继承。
            // 否则"第 2 阶段开始时"会重新读会话设置 ⇒ 用户中途改档仍会漂移。
            runStage: async (stage, chain) => {
              const child = getOrCreateOrchestrator(stage.pdcaTaskId);
              // P3：子 PDCA 的 loop_runs 挂到阶段链（stage）名下，形成父子关系
              child.setParentLoopKey(chain.taskId);
              // B5（2026-09-04）：仅注入每步独立工厂——原同时 setTAORLoop(共享) +
              // setTAORLoopFactory，executeSingleStep 优先 factory(taskId)（taskId≠sessionId），
              // 共享实例实际被忽略形成双轨；并行安全由 factory 保证。
              child.setTAORLoopFactory(this.deps.taorLoopFactory);
              await child.runFullPdca(
                buildStagePrompt(stage, chain),
                chain.sessionId,
                {
                  requirePlanApproval: false,
                  onTaskMessage,
                  // B2（2026-11-09）：demand 会话 —— 每个阶段子编排器同样执行
                  // "验收标准前置"校验（缺失即失败回执，不带病开工）
                  ...(opts?.demand ? { demand: true } : {}),
                  ...(chainPolicySnapshot
                    ? { policySnapshot: chainPolicySnapshot }
                    : {}),
                }
              );
              // 首个阶段完成采样后，后续阶段统一继承（子任务自身不重新采样）
              chainPolicySnapshot =
                child.getPolicySnapshot() ?? chainPolicySnapshot;
              // B13（2026-11-09，真机 `pdca_mw9gube7_design` / `pdca_mw9hbaiy_requirement`）：
              // 子 PDCA 挂起或失败时 `runFullPdca` 都**正常返回** ⇒ 必须显式上报，
              // 否则阶段链把未完成的阶段误判为"阶段完成"（父级假 `completed`）
              return {
                artifact: collectStageArtifact(child),
                // D4（M4）：阶段边界显式回写 token（成本护栏数据源）
                tokens: child.getTokenUsage(),
                ...readStageChildOutcome(child),
              };
            },
          },
          {
            // D4（M4）：全局成本护栏配置（PDCA_BUDGET_LIMIT_TOKENS / PDCA_BUDGET_POLICY）
            budgetLimitTokens: (() => {
              const raw = getRuntimeConfig<string>('pdca.budgetLimitTokens');
              const val = raw && !isNaN(Number(raw)) ? Number(raw) : 0;
              return Math.max(0, val);
            })(),
            budgetPolicy:
              getRuntimeConfig<string>('pdca.budgetPolicy') === 'warn'
                ? 'warn'
                : 'terminate',
          },
          // D3 消费（偏差 2）：需求追踪 ID 贯穿阶段链
          requirementId,
          // B2（2026-11-09）：demand 会话跳过阶段审批（"计划待确认"），一气呵成到交付
          // B13（2026-11-09）：父级检查点同样写入 demand 身份（此前只有子阶段检查点带）
          {
            autoApproveStages: opts?.demand === true,
            demand: opts?.demand === true,
          }
        );

        // 4.0-1（2026-09-04）：await 到阶段链完成（同快速路径——锁覆盖整个执行期）
        await stageOrch
          .run()
          .then((s) => {
            logger.info('StageOrchestrator 阶段链状态', {
              taskId,
              sessionId,
              phase: s.phase,
              currentStage: s.currentStage,
            });
            // P0-5（2026-11-06）：阶段链终态回执（用户可见）—— 完成 / 失败 / 等审批
            // S2：回合收尾语义与终态一致（非完成/失败 ⇒ 等审批，见下方 awaitingApproval 判定）
            turnEndInfo = buildPdcaTurnEndInfo({
              paused: s.phase !== 'completed' && s.phase !== 'failed',
              failed: s.phase === 'failed',
            });
            const doneStages = s.stages.filter(
              (stage) => stage.status === 'completed'
            ).length;
            // 2026-12-06（真机 `session_mxaxhbevc6e723c708`）：失败回执必须点名**阶段 + 真实原因**。
            // 旧实现固定写"阶段执行失败" ⇒ 用户/排查都无法知道卡在哪一阶段。
            const failedStage = s.stages.find(
              (stage) => stage.status === 'failed'
            );
            const failedReason =
              s.phase === 'failed'
                ? `阶段「${failedStage?.name ?? s.currentStage}」执行失败${
                    failedStage?.error
                      ? `：${failedStage.error.slice(0, 160)}`
                      : ''
                  }`
                : undefined;
            // 2026-12-06：阶段产物 → 「完成情况」要点（此前只报 X/Y 阶段完成）
            const details = buildCompletionSummary(
              s.stages.map((stage) => ({
                label: stage.name,
                status:
                  stage.status === 'completed'
                    ? ('success' as const)
                    : stage.status === 'failed'
                      ? ('failure' as const)
                      : stage.status === STAGE_STATUS_AWAITING_APPROVAL
                        ? ('waiting' as const)
                        : ('omitted' as const),
                detail: summarizeTaskOutput(
                  stage.status === 'completed'
                    ? stage.artifact
                    : (stage.error ?? stage.artifact)
                ),
              }))
            );
            this._persistTerminalNotice(
              sessionId,
              taskId,
              formatPdcaTerminalNotice({
                outcome:
                  s.phase === 'completed'
                    ? 'completed'
                    : s.phase === 'failed'
                      ? 'failed'
                      : undefined,
                awaitingApproval:
                  s.phase !== 'completed' && s.phase !== 'failed',
                // P0：阶段审批无收件箱卡 ⇒ 提示里给出确定可用的命令入口
                taskId,
                completed: doneStages,
                total: s.stages.length,
                unit: '阶段',
                error: failedReason,
                ...(details ? { details } : {}),
              }),
              {
                status:
                  s.phase === 'completed'
                    ? 'completed'
                    : s.phase === 'failed'
                      ? 'failed'
                      : 'paused',
                stepCount: s.stages.length,
                completedSteps: doneStages,
              }
            );
          })
          .catch((e) => {
            handleError(e, {
              module: 'chat:manager',
              action: 'implicitPdca_execute',
              context: { taskId, projectId },
            });
            // P0-5：阶段链异常同样给用户一条可见结论
            turnEndInfo = buildPdcaTurnEndInfo({
              failed: true,
              error: (e instanceof Error ? e.message : String(e)).slice(0, 160),
            });
            this._persistTerminalNotice(
              sessionId,
              taskId,
              formatPdcaTerminalNotice({
                outcome: 'failed',
                completed: 0,
                total: 0,
                error: (e instanceof Error ? e.message : String(e)).slice(
                  0,
                  160
                ),
              }),
              { status: 'failed' }
            );
          });
      } catch {
        // @ignore-catch — 隐性 PDCA 启动失败不影响主流程
        /* 隐性 PDCA 启动失败不影响主流程 */
      }
    } finally {
      // S2：闭合接管轮（begin 失败 ⇒ endTurn 内部 no-op）
      // P1-9：finally 中 end 失败不得跳过 span 收尾/向调用方泄漏未处理拒绝
      if (turnHandle && this.deps.turnRuntime) {
        try {
          await this.deps.turnRuntime.end(sessionId, turnHandle, turnEndInfo);
        } catch (endErr) {
          logger.error('PDCA 接管轮收尾事件写入失败', {
            sessionId,
            error: endErr instanceof Error ? endErr.message : String(endErr),
          });
        }
      }
      try {
        otel.endSpanSafe(span);
      } catch {
        // @ignore-catch — OTel span 可能已结束
        /* span 可能已结束 */
      }
    }
  }
}
