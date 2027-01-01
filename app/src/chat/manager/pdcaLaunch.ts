// MIT License
// Copyright (c) 2026 190615273@qq.com

/**
 * PdcaLaunchCoordinator —— PDCA 自动启动簇（ChatManager 拆分批 U-22/S1）
 *
 * **来源**：从 `ChatManager.ts` 外移「自动建项目 → PDCA launch → 决策轨迹落盘」整簇
 * （`_escalateToPdcaViaBareSession` / `onLongTaskSignal` / `_maybeLaunchPdca` /
 * `_persistPatternDecision` / `_persistPdcaSnapshot` / `_autoCreateProject` /
 * `_extractKeywords` / `_jaccardSimilarity`）。
 *
 * **职责（单一：把「本轮该不该起 PDCA」落成动作）**：
 *   ① 长任务信号升级（裸会话 ⇒ 建项目 ⇒ launch）
 *   ② 研究 / 验证模式分流（`selectPattern` → `instantiatePattern`）
 *   ③ 决策轨迹（SSE 事件 + `task_audit_log` + `assistant/pdca_workflow` 快照）
 *
 * **行为等价**：日志 module 名保持 `chat:manager`；launch 锁、分流顺序、`.catch` 兜底语义
 * 逐字未变（仅把 `this.` 换成注入的 deps）。
 *
 * **注入依赖**（`PdcaLaunchDeps`，全 getter/闭包 ⇒ 无字段初始化顺序陷阱）。
 */

import { getLogger } from '@openliri/infra/monitoring';
import { configManager } from '@openliri/infra/config';
import { patternFeatureFlag, selectPattern } from '@modules/query/patterns';
import { instantiatePattern, resolveFeatureGate } from '@modules/query';
import type { ChatSession } from '@modules/session/types/session.js';
import type { LiriEvent, LiriEventData } from '@modules/session/types/events';
import type { PdcaLiveCore } from '../../tasks/PdcaLiveEvents';
import {
  hasResearchIntent,
  isConsultOnlyIntent,
  isConversationalClosing,
} from '../taskIntent';
import {
  isLongTaskAutoEscalationEnabled,
  LONG_TASK_AUTO_ESCALATION_METADATA_KEY,
  LONG_TASK_AUTO_ESCALATION_SETTINGS_KEY,
} from '../longTaskEscalation';
import { decideOrchestrationRoute } from '@openliri/infra/config/orchestrationDecision';
import { isDemandSession } from '../autonomy';
import {
  isLoopShadowObserve,
  recordLoopShadow,
} from '@openliri/infra/system/loopShadow';
import { recordRouteDecision } from '@openliri/infra/utils/contracts/routeDecisionRecorder';
// P2-2（2026-11-06）：项目目标摘要（短指令 ⇒ 取助手计划标题）
import { buildProjectGoalSummary } from '../launchers/planSource';
import {
  appendSupplementToSession,
  claimLaunchEffect,
  settleLaunchEffect,
  type LaunchEffectClaim,
} from '@modules/tasks';
import {
  autoCreateProjectImpl,
  defaultEmitDecisionEvent,
  defaultWriteDecisionAudit,
  lastUserMessageId,
} from './pdcaLaunchSupport';
import type { LaunchRequestKind, PdcaLaunchDeps } from './pdcaLaunchSupport';
export {
  lastUserMessageId,
  resolveExistingSessionWorkspace,
  resolveProjectSandboxPath,
  sanitizeProjectName,
} from './pdcaLaunchSupport';
export type { LaunchRequestKind, PdcaLaunchDeps } from './pdcaLaunchSupport';

const logger = getLogger('chat:manager');

export class PdcaLaunchCoordinator {
  /** LRO-11：已提示过"仍在普通对话循环"的会话（每会话一次，防刷屏） */
  private readonly _longTaskHinted = new Set<string>();

  /**
   * 2026-12-11（S1）：**编排启动的唯一门** —— 已放行的请求记账（`<sessionId>|<kind>|<key>`）。
   *
   * 现场：同一条提问在 4 分钟内被自动接管 4 次（同一 `planId` 4 份步骤清单、4 条快照）
   * ⇒ 聊天流里同一提问下多出多张任务卡与多串输出。此前幂等只做在 `onLongTaskSignal` 一处，
   * `maybeLaunch` / 系统续跑各有一套锁 ⇒ 同一请求仍可被不同入口重复启动。
   *
   * 用持久化消息 id（而非文案）做键：同一句话可以是两个不同请求（CS02）。
   */
  private readonly _launchedRequests = new Set<string>();

  /** 启动资格判定（只读；入口据此在"建项目/分解"等副作用之前早退，不记账） */
  private _hasLaunched(
    sessionId: string,
    kind: LaunchRequestKind,
    key: string | undefined
  ): boolean {
    if (!key || kind === 'resume') return false;
    return this._launchedRequests.has(`${sessionId}|${kind}|${key}`);
  }

  /**
   * 取得启动资格：**并发锁 + 请求幂等**的唯一判定点。
   *
   * - 并发锁（`launchingSessions`）：同一会话同时只允许一个启动在途（旧语义逐字保留）；
   * - 请求幂等：`auto` / `explicit` 记账，`resume` 不记账（见 `LaunchRequestKind` 注释）。
   *
   * @returns `false` ⇒ 已有在途启动或该请求已放行过（调用方必须直接返回）
   */
  private _acquireLaunch(
    sessionId: string,
    kind: LaunchRequestKind,
    key: string | undefined
  ): boolean {
    if (this.deps.launchingSessions.has(sessionId)) return false;
    if (this._hasLaunched(sessionId, kind, key)) return false;
    this.deps.launchingSessions.add(sessionId);
    if (key && kind !== 'resume') {
      this._launchedRequests.add(`${sessionId}|${kind}|${key}`);
    }
    return true;
  }

  /** 释放启动资格（与 `_acquireLaunch` 成对；失败/成功都必须调用） */
  private _releaseLaunch(sessionId: string): void {
    this.deps.launchingSessions.delete(sessionId);
  }

  constructor(private readonly deps: PdcaLaunchDeps) {}

  /**
   * D3（2026-09-25，`.trae/specs/long-task-routing.md` §3.6）：**运行中长任务信号**触发的升级入口
   * （由 `streamMessageFlow` 在回合收尾时经 `host.onLongTaskSignal` 调用）。
   *
   * 闸门（纯判定 `shouldEscalateLongTask`）：长任务信号 + **轮次闸 ≥2 轮** + 非 Code Mode。
   * #2934：项目/工作区归属会话同样允许升级，`escalateViaBareSession → autoCreateProject`
   * 会复用既有 projectId（不重复创建项目）。
   */
  async onLongTaskSignal(
    session: ChatSession,
    fact: { pendingTodoCount: number; consumedTurns: number }
  ): Promise<void> {
    const lastUserContent = this.deps.recentUserText(session, 3);
    // #2934：自动接管 opt-out（会话级覆盖 > 设置级 > 默认开启）—— 关闭时静默跳过，不再催办
    const metadata = session.metadata as
      | Record<string, unknown>
      | undefined;
    const autoEscalationEnabled = isLongTaskAutoEscalationEnabled({
      sessionValue: metadata?.[LONG_TASK_AUTO_ESCALATION_METADATA_KEY],
      settingValue: configManager.getConfigValue(
        LONG_TASK_AUTO_ESCALATION_SETTINGS_KEY
      ),
    });
    const userMessageCount = (
      session.messages?.filter((m) => m.role === 'user') ?? []
    ).length;
    // P2-1（2026-11-28）：升级**目标**只取最后一条用户消息 ——
    // 旧实现把最近 3 条用户话都拼进计划源，目标里混入已完成的历史请求。
    const lastUserOnly = this.deps.recentUserText(session, 1).trim();
    const turnKey = lastUserMessageId(session);
    // O1-1：统一编排决策表（长任务入口），替换此处第二份闸门判断
    const orchestrationDecision = decideOrchestrationRoute({
      entry: 'long_task_signal',
      text: lastUserOnly,
      signals: { longTask: true },
      codeMode: this.deps.shouldUseCodeMode(lastUserContent),
      userMessageCount,
      pendingTodoCount: fact.pendingTodoCount,
      autoEscalationEnabled,
      projectId:
        typeof metadata?.projectId === 'string'
          ? metadata.projectId
          : undefined,
      idempotencyKey: turnKey,
      planDriven: this.deps.shouldUsePlanDrivenLoop(lastUserOnly),
    });
    if (orchestrationDecision.reason === 'auto-escalation-disabled') {
      logger.info('pdca:long_task_signal_skipped', {
        sessionId: session.id,
        reason: 'auto_escalation_disabled',
        decision: orchestrationDecision.decision,
        gate: orchestrationDecision.gate,
        pendingTodoCount: fact.pendingTodoCount,
        consumedTurns: fact.consumedTurns,
      });
      return;
    }
    const shouldEscalate = orchestrationDecision.decision === 'launch_pdca';
    if (!shouldEscalate) {
      logger.debug('pdca:long_task_signal_skipped', {
        sessionId: session.id,
        reason: orchestrationDecision.reason,
        decision: orchestrationDecision.decision,
        source: orchestrationDecision.source,
        gate: orchestrationDecision.gate,
        targetEngine: orchestrationDecision.targetEngine,
        pendingTodoCount: fact.pendingTodoCount,
        consumedTurns: fact.consumedTurns,
        userMessageCount,
      });
      // LRO-11（2026-10-26）：**用户可见**告知"仍在普通对话循环"——此前只在日志里，
      // 用户会以为长任务已被编排接管。
      // P2（2026-12-06）：不只打印提示——给出**显式选择**（继续 / 升级 /goal / 收尾），
      // 避免用户不知道该回复什么而让长任务继续无边界空转。每会话只提示一次（防刷屏）。
      // #1874：未完成待办为 0（通常上一轮已交付总结）时不再机械催选，仅保留 debug 日志。
      const alreadyHinted =
        (session.metadata as { longTaskHinted?: unknown } | undefined)
          ?.longTaskHinted === true;
      if (
        fact.pendingTodoCount > 0 &&
        !this._longTaskHinted.has(session.id) &&
        !alreadyHinted
      ) {
        this._longTaskHinted.add(session.id);
        // #2792：提示状态持久化（跨重启只提示一次）；提示按任务消息投递，
        // 避免被当作普通助手正文进入模型上下文/覆盖本轮答案。
        (session.metadata as { longTaskHinted?: boolean }).longTaskHinted =
          true;
        try {
          await this.deps.persistSessionMetadata(session);
        } catch (err) {
          logger.warn('pdca:long_task_hint_metadata_persist_failed', {
            sessionId: session.id,
            error: err instanceof Error ? err.message : String(err),
          });
        }
        this.deps.notifyUser?.(
          session.id,
          `🧭 检测到长任务信号（未完成待办 ${fact.pendingTodoCount} 个 / 已耗 ${fact.consumedTurns} 轮）。` +
            '本次未自动切换编排，请选择下一步：\n' +
            '- 回复「继续」：在当前对话循环继续推进；\n' +
            '- 发送 `/goal start <描述>`：改为分步执行 + 逐步验收；\n' +
            '- 回复「先收尾」：我立即汇总当前进展与未完成项。',
          { taskType: 'pdca-mode', isTaskMessage: true, longTaskHint: true }
        );
      }
      return;
    }
    // 2026-12-11（S1）：同一请求只自动接管**一次**（唯一门见 `_acquireLaunch`）。
    // 现场：同一提问 4 分钟内被接管 4 次，同一 planId 写入 4 份步骤清单 ⇒ 聊天流里同一提问
    // 下多出多张任务卡与多串输出（用户读作"AI 返回了两个"）。
    if (this._hasLaunched(session.id, 'auto', turnKey)) {
      logger.info('pdca:long_task_signal_skipped', {
        sessionId: session.id,
        reason: 'already_escalated_for_turn',
        userMessageId: turnKey,
        pendingTodoCount: fact.pendingTodoCount,
        consumedTurns: fact.consumedTurns,
      });
      return;
    }
    logger.info('pdca:long_task_signal_escalation', {
      sessionId: session.id,
      decision: orchestrationDecision.decision,
      reason: orchestrationDecision.reason,
      source: orchestrationDecision.source,
      gate: orchestrationDecision.gate,
      targetEngine: orchestrationDecision.targetEngine,
      idempotencyKey: orchestrationDecision.idempotencyKey,
      pendingTodoCount: fact.pendingTodoCount,
      consumedTurns: fact.consumedTurns,
      userMessageCount,
    });
    // P3 路由器/Worker 硬分离：主会话只负责评估/路由/人工交接，不替 Worker 写技术计划；
    // Worker（PDCA/PDL）的目标源只取用户本轮原话（助手技术方案不进入任务描述）。
    // 用户原话为空 ⇒ 不升级（避免从助手产物臆造任务目标）。
    const description = lastUserOnly;
    if (!description.trim()) {
      logger.info('pdca:long_task_signal_skipped', {
        sessionId: session.id,
        reason: 'empty_description',
        pendingTodoCount: fact.pendingTodoCount,
        consumedTurns: fact.consumedTurns,
        userMessageCount,
      });
      return;
    }
    // 记账在唯一门内完成（`maybeLaunch._acquireLaunch`）：本入口只做"开工前早退"，
    // 避免在建项目/分解之后才发现请求已接管。
    await this.escalateViaBareSession({
      session,
      // BUG-A（2026-10-27）：兜底文案是**系统文案**而非模型产出 ⇒ 用用户任务原句作描述
      //（判定走结构化标记，禁止文案匹配 —— CS02）。
      assistantContent: description,
      lastUserContent: lastUserOnly,
      // LRO-11：信号已证明是长任务 ⇒ 不允许被"消息长度 ≤60"判成单步直执行
      forceDecompose: true,
    });
  }

  /**
   * B6（2026-11-09，设计稿 §5-1）：demand 会话**执行中**收到新消息 ⇒ 作为补充需求
   * 并入当前计划（不切模式、不重开任务）。
   *
   * 命中活跃编排器 ⇒ 并入 + 告知用户 + 本次 launch 直接短路；
   * 未命中（无在跑任务）⇒ 返回 false，调用方照常走既有判定（行为不变）。
   */
  private _mergeDemandSupplement(session: ChatSession): boolean {
    if (!isDemandSession(session.metadata)) return false;
    const text = this.deps.recentUserText(session, 1).trim();
    if (!text || !appendSupplementToSession(session.id, text)) return false;
    logger.info('pdca:demand_supplement_merged', {
      sessionId: session.id,
      length: text.length,
    });
    this.deps.notifyUser?.(
      session.id,
      '📎 已把这条补充需求并入当前任务，继续按原计划推进。',
      { taskType: 'pdca-mode' }
    );
    return true;
  }

  /**
   * 裸会话 ⇒ PDCA 编排升级（**单一动作入口**）：建项目 → `maybeLaunch`。
   */
  async escalateViaBareSession(params: {
    session: ChatSession;
    assistantContent: string;
    lastUserContent: string;
    /** 2026-12-06：分流判定用的本轮消息（缺省回退 lastUserContent） */
    routingUserContent?: string;
    /** LRO-11：长任务信号升级 ⇒ 强制分解 */
    forceDecompose?: boolean;
  }): Promise<void> {
    const { session, assistantContent, lastUserContent } = params;
    const routingUserContent = params.routingUserContent ?? lastUserContent;
    // 2026-12-06（会话 `session_mxbt7dyl9a56812e89`）：纯咨询/讨论轮不建项目、不起编排。
    if (isConsultOnlyIntent(routingUserContent)) {
      logger.info('pdca:bare_session_escalation_skipped', {
        sessionId: session.id,
        reason: 'consult_only',
        intent: routingUserContent.slice(0, 60),
      });
      return;
    }
    // 2026-12-06（真机 `session_mxaxhbevc6e723c708`）：收尾/确认类短句不建项目、不启动编排。
    // 真机用户说"可以了，仅仅是测试验证。"后仍建项目并启动阶段链（约 10 分钟）。
    if (isConversationalClosing(routingUserContent)) {
      logger.info('pdca:bare_session_escalation_skipped', {
        sessionId: session.id,
        reason: 'conversational_closing',
        intent: routingUserContent.slice(0, 60),
      });
      return;
    }
    // P0（2026-11-24）：空描述**不得**建项目 / 建任务（真机空目标 3 阶段链事故）。
    // 放在自动建项目之前，避免留下一个无人认领的空项目。
    // P3 路由器/Worker 硬分离：Worker 目标源优先取用户本轮原话（主会话助手方案不充当技术计划）；
    // 用户原话缺失才回退既有 assistantContent 兼容旧调用方。
    const description = lastUserContent.trim()
      ? lastUserContent.trim()
      : assistantContent.trim();
    if (!description) {
      logger.info('pdca:bare_session_escalation_skipped', {
        sessionId: session.id,
        reason: 'empty_description',
      });
      return;
    }
    // B6：已在执行的 demand 任务 ⇒ 补充需求并入，不建新项目、不重开任务
    if (this._mergeDemandSupplement(session)) return;
    // O1-3：launch effect 幂等闸门（先落盘后执行）—— 跨重启同 session+消息 id 只启动一次；
    // 覆盖长任务自动升级与裸会话直接升级两条入口；队列不可用时 fail-open 回落进程内闸门。
    const turnKey = lastUserMessageId(session);
    let launchClaim: LaunchEffectClaim | null = null;
    if (turnKey) {
      launchClaim = await claimLaunchEffect({
        sessionId: session.id,
        requestKey: turnKey,
        payload: {
          sessionId: session.id,
          forceDecompose: params.forceDecompose === true,
          routingUserContent: routingUserContent.slice(0, 200),
        },
      });
      if (!launchClaim.claimed) {
        logger.info('pdca:bare_session_escalation_skipped', {
          sessionId: session.id,
          reason: 'durable_launch_duplicate',
          userMessageId: turnKey,
        });
        return;
      }
    }
    try {
      // P2-2（2026-11-06）：短指令（"按计划执行"）时项目名取助手计划的标题，
      // 避免出现「按计划直接执行 全部执行 P0-P6 …」这类拼接式项目名。
      const goalSummary = buildProjectGoalSummary(lastUserContent, description);
      const projectId = await this.autoCreateProject(session, undefined, {
        hasGoal: true,
        deliverables: 1,
        goalSummary,
      });
      if (projectId) {
        this.maybeLaunch(session, description, projectId, lastUserContent, {
          forceDecompose: params.forceDecompose,
          routingUserContent,
          // 本入口已在 escalateViaBareSession 外层领取 durable launch effect ⇒ 内层不重复领取
          skipDurableLaunchGuard: true,
        });
      }
    } finally {
      if (launchClaim) await settleLaunchEffect(launchClaim);
    }
  }

  /**
   * D3 三期（2026-11-14）：**系统级续跑**既有计划。
   *
   * 与 `maybeLaunch` 的区别：不重新分解、不新建计划，直接把 `planId` 交给
   * `PlanDrivenLoop`（`opts.resumePlanId`）采纳既有计划继续执行。
   *
   * @returns 是否已交给 launcher（`false` = 未装配 launcher / 会话已有 launch 在途；
   *   `'frozen'` = 影子模式冻结，只记录不执行）
   */
  resumePlan(params: {
    sessionId: string;
    planId: string;
    /** 计划描述（作为本次 PDL 的"计划源"，用于步骤 prompt 回锚） */
    description: string;
  }): boolean | 'frozen' {
    // P3-3（2026-12-03）：影子模式**最先判定** —— 若先走装配/忙检查并返回 false，
    // recovery 会回退"消息注入"把计划继续跑起来，等于没冻结。
    if (isLoopShadowObserve()) {
      void recordLoopShadow({
        at: Date.now(),
        loopType: 'pdca',
        loopKey: params.planId,
        sessionId: params.sessionId,
        triggerKind: 'system',
        detail: { action: 'resume' },
      });
      logger.info('计划系统级续跑冻结：影子模式只记录不执行', {
        sessionId: params.sessionId,
        planId: params.planId,
      });
      return 'frozen';
    }
    const launcher = this.deps.getPdcaLauncher();
    if (!launcher) {
      logger.warn('计划系统级续跑跳过：PDCA launcher 未装配', {
        sessionId: params.sessionId,
        planId: params.planId,
      });
      return false;
    }
    // S1：续跑只受**并发锁**（`resume` 不记账）—— 审批后续跑/恢复本来就会对同一计划多次续跑
    if (!this._acquireLaunch(params.sessionId, 'resume', params.planId)) {
      logger.warn('计划系统级续跑跳过：会话已有 launch 在途', {
        sessionId: params.sessionId,
        planId: params.planId,
      });
      return false;
    }
    void launcher
      .launch(
        // projectId：启动期无请求作用域 ⇒ 空串（PDL 内部仍会用会话解析 workspaceId）
        '',
        params.description,
        params.sessionId,
        params.description,
        true,
        { resumePlanId: params.planId }
      )
      .catch((err: unknown) => {
        logger.warn('计划系统级续跑失败', {
          sessionId: params.sessionId,
          planId: params.planId,
          error: err instanceof Error ? err.message : String(err),
        });
      })
      .finally(() => {
        this._releaseLaunch(params.sessionId);
      });
    return true;
  }

  /**
   * P0-1（2026-09-06，A1）：PDCA launch 统一出口（同轮串联）。
   *
   * 含：会话级 launch 锁（防重复卡片）、分流决策 trace（SSE + task_audit_log）、
   * `_pdcaLauncher.launch` 双路径（PDL 快速 / 阶段链）调用。
   */
  maybeLaunch(
    session: ChatSession,
    assistantContent: string,
    projectId: string,
    lastUserContent: string | undefined,
    /** LRO-11：长任务信号升级 ⇒ 强制分解 */
    opts?: {
      forceDecompose?: boolean;
      /** 2026-12-06：分流判定用的本轮消息（缺省回退 lastUserContent） */
      routingUserContent?: string;
      /** S1：请求键（缺省 = 最后一条用户消息 id；无 id ⇒ 只受并发锁约束） */
      requestKey?: string;
      /** S1：请求类别（缺省 `auto`：同一请求只放行一次） */
      requestKind?: LaunchRequestKind;
      /**
       * O1-3：外层入口（escalateViaBareSession）已领取 durable launch effect 时置 true，
       * 避免同一 session+message 重复领取导致内层误跳过。
       */
      skipDurableLaunchGuard?: boolean;
    }
  ): void {
    const launcher = this.deps.getPdcaLauncher();
    // 2026-12-06（真机 `session_mxaxhbevc6e723c708`）：收尾/确认类短句不启动编排。
    // 描述仍可用 lastUserContent（上下文），但**分流判定**必须只读本轮消息。
    const routingText = opts?.routingUserContent ?? lastUserContent ?? '';
    if (isConversationalClosing(routingText)) {
      logger.info('pdca:launch_skip_conversational_closing', {
        sessionId: session.id,
        projectId,
        intent: routingText.slice(0, 60),
      });
      return;
    }
    // 2026-12-06（会话 `session_mxbt7dyl9a56812e89`）：纯咨询/讨论轮不启动编排。
    if (isConsultOnlyIntent(routingText)) {
      logger.info('pdca:launch_skip_consult_only', {
        sessionId: session.id,
        projectId,
        intent: routingText.slice(0, 60),
      });
      return;
    }
    // P0（2026-11-24）：描述为空不得进入编排（真机空目标 3 阶段链事故）。
    // 工具型收尾的 `assistantContent` 常为 `''`（S6 既有注释），此处回退最近用户文本；
    // 两者都空 ⇒ 放弃本次 launch（不建任务、不留空项目）。
    // P3 路由器/Worker 硬分离：主会话助手正文不作为 Worker 技术计划；优先用户本轮原话，
    // 仅当用户原话缺失时兼容回退 assistantContent。
    const description = (lastUserContent ?? '').trim()
      ? (lastUserContent ?? '').trim()
      : assistantContent.trim();
    if (!description) {
      logger.warn('pdca:launch_skip_empty_description', {
        sessionId: session.id,
        projectId,
      });
      return;
    }
    // #1619：PDCA 入口同样落一条统一路由决策事件（source=pdca，可回放）
    void recordRouteDecision({
      sessionId: session.id,
      text: routingText,
      source: 'pdca',
    });
    // B6：已在执行的 demand 任务 ⇒ 补充需求并入，不重开任务
    if (this._mergeDemandSupplement(session)) return;
    // S1：**唯一启动门**（并发锁 + 请求幂等）。建项目/决策轨迹都发生在门之前，
    // 因此重复请求在这里被拦下时不会留下第二份项目与快照。
    const requestKey = opts?.requestKey ?? lastUserMessageId(session);
    const requestKind = opts?.requestKind ?? 'auto';
    if (!this._acquireLaunch(session.id, requestKind, requestKey)) {
      logger.warn('pdca:launch_skip_duplicate', {
        sessionId: session.id,
        projectId,
        requestKind,
        requestKey: requestKey ?? 'none',
      });
      return;
    }
    // P0-3（2026-09-06，Teamwork）：研究模式分流——研究型意图 && COMPETITIVE_STRATEGY
    // feature 开启时优先走候选生成 + 对抗评审编排（launchResearch），不占用 PDCA 阶段链；
    // 与 Code Mode 互斥（研究任务由编排直接回复，不进 code_run 沙箱）。成本门控：feature 默认关。
    //
    // A1（2026-10-01，`.trae/specs/pattern-executable-assembly.md` §3.3）：模式规则收敛到
    // `selectPattern`（单一事实源）——本层不再重述「研究 → competitive_strategy」，只
    // ① 用任务特征构造 spec ② 读装配入口标识决定去向。
    //
    // #4（2026-11-15，`.trae/specs/self-verify-turn-surface.md` §3.4）：**验证线路**（verify /
    // refine）的判定与配方应用已前移到**每轮入口**（`chat/manager/verifyRecipeTurn.ts`）——
    // 同一 `lastUserContent` ⇒ 结论相同，故本层只承担研究分流，不再重复判定/应用。
    // O1-1：PDCA 路径先经统一决策表（这里只决定 pdl/stage 目标引擎与语义标注，
    // 复杂度门仍由既有 `shouldUsePlanDrivenLoop` 单一事实源给出）
    const planDrivenRaw = this.deps.shouldUsePlanDrivenLoop(routingText);
    const pdcaRouteDecision = decideOrchestrationRoute({
      entry: 'explicit_goal',
      text: routingText,
      signals: { explicitGoal: true },
      planDriven: planDrivenRaw,
      projectId,
      idempotencyKey: requestKey,
    });
    const researchIntent = hasResearchIntent(routingText);
    const researchPattern = selectPattern({
      complexity: 'complex',
      research: researchIntent,
    });
    // A8 最后一公里（2026-10-04，`.trae/specs/pattern-assembly-runtime.md` §4.1）：
    // 装配描述不再由本层**裸读 assembler 字符串比较**，改经装配入口 `instantiatePattern`
    // 解析为可执行路由（未接线者显式 `unavailable`）。行为不变。
    const researchInstantiation = researchPattern
      ? instantiatePattern(researchPattern)
      : null;
    const patternFeature = researchPattern
      ? patternFeatureFlag(researchPattern.name)
      : undefined;
    // 2026-11-03：门控读用户设置（env 优先）—— `coreFeature` 只看 env/变体/默认，
    // 设置页写入的 `features.selfVerifyPattern` 会被忽略（死开关）。
    const patternGateEnabled = patternFeature
      ? resolveFeatureGate(patternFeature)
      : true;
    // O1-1：研究分流同样走统一决策表（信号/门控/装配事实入参）
    const researchDecision = decideOrchestrationRoute({
      entry: 'research_intent',
      text: routingText,
      signals: { research: researchIntent },
      gates: { COMPETITIVE_STRATEGY: patternGateEnabled },
      researchPatternReady: researchInstantiation?.status === 'ready',
      researchPatternRoute:
        researchInstantiation?.status === 'ready'
          ? researchInstantiation.route
          : undefined,
      planDriven: planDrivenRaw,
      projectId,
      idempotencyKey: requestKey,
    });
    const researchMode = researchDecision.decision === 'launch_research';
    if (researchIntent) {
      this.persistPatternDecision(session.id, {
        site: 'research_dispatch',
        selected: researchPattern?.name ?? null,
        ...(researchInstantiation
          ? researchInstantiation.status === 'ready'
            ? { status: 'ready' as const, route: researchInstantiation.route }
            : { status: 'unavailable' as const }
          : {}),
        ...(patternFeature
          ? {
              featureGate: {
                flag: patternFeature,
                enabled: patternGateEnabled,
              },
            }
          : {}),
        applied: researchMode,
      }).catch((e: unknown) => {
        // @ignore-catch — 轨迹落盘失败不影响编排分流（CS03）
        logger.debug('pattern:decision_persist_failed', { error: String(e) });
      });
    }
    if (researchMode) {
      logger.info('研究模式分流（P0-3）', {
        sessionId: session.id,
        projectId,
        messagePreview: (lastUserContent || '').slice(0, 50),
      });
      this._traceDecision({
        session,
        projectId,
        decision: 'research',
        message: '研究模式：候选生成 + 对抗评审',
        reasons: ['research-intent', 'competitive-feature'],
        // 研究分流的决策轨迹不写审计库（与改动前逐字一致）
        writeAudit: false,
      });
      this._launchWithDurableGuard({
        sessionId: session.id,
        requestKey,
        payload: {
          sessionId: session.id,
          source: 'maybeLaunch',
          mode: 'research',
          projectId,
        },
        skip: opts?.skipDurableLaunchGuard === true,
        launch: () =>
          launcher!.launchResearch(
            projectId,
            description,
            session.id,
            lastUserContent
          ),
      });
      return;
    }
    // P0-1（2026-11-10，demand 准入门）：demand **不再无条件**走经典阶段链。
    // B2 当初的理由是"PDL 不产出验收标准"，该缺口已由 `TaskDecomposer` 的
    // `acceptanceCriteria` + `PlanDrivenLoop` 的 fail-closed 前置补齐 ⇒ 现在与交互会话
    // 共用同一个复杂度门：简单目标走 PDL 快路径（省掉两段子 PDCA），复杂/危险才上阶段链。
    const demandMode = isDemandSession(session.metadata);
    // OBS（M3a）：分流决策 trace——记录走 PDL 快速路径还是经典阶段链
    // O1-1：目标引擎取自统一决策表（`pdca_pdl` / `pdca_stage_chain`）
    const usePlanDriven = pdcaRouteDecision.targetEngine === 'pdca_pdl';
    const decisionReasons = demandMode
      ? usePlanDriven
        ? ['demand-goal', 'simple']
        : ['demand-goal', 'complex-or-dangerous']
      : usePlanDriven
        ? ['simple', 'no-dangerous-tool']
        : ['complex-or-dangerous'];
    const decisionMsg = demandMode
      ? usePlanDriven
        ? '许愿式：跳过计划待确认，快速路径执行（验收标准前置）'
        : '许愿式：跳过阶段审批，走经典 PDCA 阶段链'
      : usePlanDriven
        ? '简单任务走 PlanDrivenLoop 快速路径'
        : '复杂/危险任务走经典 PDCA 阶段链';
    this._traceDecision({
      session,
      projectId,
      decision: usePlanDriven ? 'pdl' : 'stage-chain',
      message: decisionMsg,
      reasons: decisionReasons,
      writeAudit: true,
    });
    this._launchWithDurableGuard({
      sessionId: session.id,
      requestKey,
      payload: {
        sessionId: session.id,
        source: 'maybeLaunch',
        mode: usePlanDriven ? 'pdl' : 'stage-chain',
        projectId,
      },
      skip: opts?.skipDurableLaunchGuard === true,
      launch: () =>
        launcher!.launch(
          projectId,
          description,
          session.id,
          lastUserContent || undefined,
          // S3（P1-5 §5 S3）：两层分流决策（复杂度门 + 危险工具 + message 粒度 hash 10%）
          usePlanDriven,
          // LRO-11：长任务信号升级 ⇒ 强制分解（压过消息长度门）；
          // B2（2026-11-09）：demand 会话把自主度交给启动器（阶段审批自动放行）
          { ...opts, demand: demandMode }
        ),
    });
  }

  /**
   * O1-3：直接 maybeLaunch 路径的 durable launch effect 闸门（跨重启 at-most-once）。
   * 外层 escalateViaBareSession 已领取时传 `skip:true`；队列不可用时 fail-open。
   */
  private _launchWithDurableGuard(params: {
    sessionId: string;
    requestKey?: string;
    payload: Record<string, unknown>;
    skip: boolean;
    launch: () => Promise<void>;
  }): void {
    void (async () => {
      let claim: LaunchEffectClaim | null = null;
      if (!params.skip && params.requestKey) {
        claim = await claimLaunchEffect({
          sessionId: params.sessionId,
          requestKey: params.requestKey,
          payload: params.payload,
        });
        if (!claim.claimed) {
          logger.info('pdca:launch_skip_duplicate_durable', {
            sessionId: params.sessionId,
            requestKey: params.requestKey,
          });
          this._releaseLaunch(params.sessionId);
          return;
        }
      }
      try {
        await params.launch();
      } catch {
        /* 隐性引擎失败不阻塞消息流 */
      } finally {
        if (claim) await settleLaunchEffect(claim);
        this._releaseLaunch(params.sessionId);
      }
    })();
  }

  /**
   * 编排模式**决策轨迹**落 session 事件（log-only，**不入消息 surface**）。
   *
   * 与 `persistPdcaSnapshot` 同法：写入走**唯一入口** `appendStreamEvent`；`seq` 传 **0**
   * 交 `EventLog.append` 在 mutex 内原子分配（自行 `tail+1` 会与并发写者撞号，
   * 撞号按幂等丢弃 ⇒ 轨迹静默丢失；2026-11-15 修正）。
   */
  private async persistPatternDecision(
    sessionId: string,
    data: LiriEventData<'pattern/decision'>
  ): Promise<void> {
    await this.deps.appendStreamEvent(sessionId, {
      type: 'pattern/decision',
      seq: 0,
      time: Date.now(),
      sessionId,
      data,
    } as LiriEvent);
  }

  /**
   * 分流决策轨迹：**三条互不阻塞的落盘**（2026-11-28，台账「自动升级未写 pdca_workflow 快照」）。
   *
   * 此前三条链路被串成一条 `.then` 链（事件广播 → 审计库 → 聊天卡片快照），且末尾 `.catch`
   * 全静默：审计库（SQLite）写失败就**整条链中止** ⇒ 用户可见的 `pdca_workflow` 卡片静默丢失，
   * 而同一链前面的徽标/事件看起来一切正常 —— 与真机「升级成功但消息流没有卡片」的表现一致
   * （原现场日志已轮转，无法逐条复验；此处按**读码可证的耦合**解耦，并给每条链路留痕）。
   *
   * 现在三条各自独立发起、各自 `catch`：
   * ① 实时事件（前端 banner/徽标）失败 ⇒ `debug`；
   * ② 审计库失败 ⇒ `warn`（不影响卡片）；
   * ③ 聊天卡片快照失败 ⇒ `warn`（带上原因，不再无声）。
   */
  private _traceDecision(input: {
    session: ChatSession;
    projectId?: string;
    decision: 'pdl' | 'stage-chain' | 'research';
    message: string;
    reasons?: string[];
    /** 是否同时写审计库（研究分支不写，与改动前一致） */
    writeAudit: boolean;
  }): void {
    const { session, projectId, decision, message, reasons } = input;
    const core: PdcaLiveCore = {
      sessionId: session.id,
      ...(projectId ? { projectId } : {}),
    };

    // ① 实时事件：自动启动信号 + 决策轨迹（供前端 banner/徽标）
    const emitEvent = this.deps.emitDecisionEvent ?? defaultEmitDecisionEvent;
    void emitEvent('pdca:auto_launched', core, { decision, message })
      .then(() =>
        emitEvent('pdca:decision', core, {
          decision,
          message,
          ...(reasons ? { reasons } : {}),
        })
      )
      .catch((e: unknown) => {
        // @ignore-catch — 实时事件属可观测性旁路，不影响分流与卡片
        logger.debug('pdca:decision_event_failed', {
          sessionId: session.id,
          error: String(e),
        });
      });

    // ② 审计库（原 `new SqliteTaskStore()` 但从未 `init()` ⇒ 审计一直抛错，台账 D-100）
    if (input.writeAudit) {
      const writeAudit =
        this.deps.writeDecisionAudit ?? defaultWriteDecisionAudit;
      void writeAudit({
        taskId: `session:${session.id}`,
        eventType: 'pdca_decision',
        oldStatus: null,
        newStatus: decision,
        detail: JSON.stringify({
          reasons: reasons ?? [],
          message,
          projectId: projectId ?? null,
        }),
        timestamp: Date.now(),
      }).catch((e: unknown) => {
        logger.warn('pdca:decision 审计写入失败（不影响聊天卡片）', {
          sessionId: session.id,
          error: String(e),
        });
      });
    }

    // ③ 聊天卡片快照（用户可见）：独立链路，失败必须留痕
    void this.persistPdcaSnapshot(
      session,
      projectId,
      decision,
      message,
      reasons
    ).catch((e: unknown) => {
      logger.warn('pdca_workflow 快照写入失败（消息流将无卡片）', {
        sessionId: session.id,
        error: String(e),
      });
    });
  }

  /**
   * P2-A（2026-09-17）：PDCA 自动启动 → 聊天正文内嵌卡片（只存启动快照）。
   *
   * 2026-11-28：`appendStreamEvent` **不抛错**，失败以 `{ok:false, reason}` 返回 ⇒
   * 必须显式检查并留痕，否则卡片丢失仍然无声。
   */
  private async persistPdcaSnapshot(
    session: ChatSession,
    projectId: string | undefined,
    decision: 'pdl' | 'stage-chain' | 'research',
    message: string,
    reasons?: string[]
  ): Promise<void> {
    const result = await this.deps.appendStreamEvent(session.id, {
      type: 'assistant/pdca_workflow',
      seq: 0,
      time: Date.now(),
      sessionId: session.id,
      data: {
        decision,
        stage: 'plan',
        status: 'started',
        message,
        ...(projectId ? { projectId } : {}),
        ...(reasons ? { reasons } : {}),
      },
    } as LiriEvent);
    // 事件层拒绝（未知类型 / 非法载荷 / 写盘失败）以返回值表达，不抛错 ⇒ 必须检查
    const refused =
      typeof result === 'object' &&
      result !== null &&
      (result as { ok?: unknown }).ok === false;
    if (refused) {
      logger.warn('pdca_workflow 快照被事件层拒绝（消息流将无卡片）', {
        sessionId: session.id,
        decision,
        reason: (result as { reason?: unknown }).reason ?? 'no-reason',
      });
    }
  }

  /**
   * P0: 自动建项目 — 检测到 goal + deliverables 时静默创建项目。
   * 返回值 = projectId（成功新建/关联）或 null（失败）；失败仅告警，不阻塞消息流（CS03）。
   *
   * 2026-10-31 P1（会话/项目隔离缺陷 R1）：归属写入**一律带守卫**，禁止无守卫覆写。
   * 真机事故：`proj_1793402819293_54c217`（项目名 = 系统提示词原文）把 3 个不同目录的会话
   * 全部改写成同一个 projectId。守卫见下 ①-⑤。
   */
  async autoCreateProject(
    session: ChatSession,
    workspaceId: string | undefined,
    result: { hasGoal: boolean; deliverables: number; goalSummary?: string }
  ): Promise<string | null> {
    const projectId = await autoCreateProjectImpl(
      this.deps,
      session,
      workspaceId,
      result
    );
    return projectId;
  }
}
