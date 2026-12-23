// MIT License
// Copyright (c) 2026 190615273@qq.com

/**
 * ChatRecovery —— 启动期恢复装配 / yield 恢复器 / 会话内部续跑（ChatManager 拆分批 A4b）
 *
 * **来源**：提取自 `ChatManager.ts` 的 C18 恢复/yield 簇（D-01/D-03 文件规模债拆分）；
 * 方案见 `.trae/specs/file-size-debt-partition-plan.md` §9.3 / §13（A4b）。
 *
 * **职责（单一：恢复装配与内部续跑）**：
 *   ① `bootstrapYieldRecovery`：启动期 yield 恢复装配（先重建等待集 → 再装配恢复器）
 *   ② `bootstrapRecovery`：恢复编排入口（`sessionCrash → [sessionState] → yieldRecovery → lineage`）
 *   ③ `ensureYieldResumerInstalled`：装配 yield 恢复器（幂等；内含结算回放）
 *   ④ `resumeSessionInternally`：系统续跑一次会话（内部消费 `streamMessage`，不依赖 HTTP/SSE）
 *   ⑤ `rebuildTrailingTurnFromEvents`：无自动检查点时从 events.jsonl 尾部重建未完成 turn
 *
 * **⚠️ 与 A4b 计划的偏差（2026-10-05）**：`_rebuildTrailingTurnFromEvents` 在宿主
 * `resumeStream()` 中确有调用者（以实际内容为准，非"无宿主调用者"）⇒ 宿主不保留薄转发，
 * 改为宿主的 `resumeStream()` 直接调用本模块的 `rebuildTrailingTurnFromEvents`。
 * `_resumeSessionInternally` 无宿主调用者 ⇒ 整体迁出（宿主不保留）。
 *
 * **日志 module 名保持不变**：仍为 `chat:manager`（行为等价）。
 *
 * **注入依赖**（`ChatRecoveryDeps`，全 getter/闭包 ⇒ 无字段初始化顺序陷阱）：
 * 会话网关 / 会话生命周期 / 消息服务 / 事件日志 / token 追踪器 / 最新 turn / 流式入口，
 * 以及两个恢复器字段（`_yieldResumerInstalled` / `_yieldResumerUninstall`，被宿主 `cleanup()`
 * 直接读写）仍归宿主所有 —— 本模块不持有，经 getter/setter 注入。
 */

import { AWAITING_APPROVAL_FINISH_REASON, STATUS_TYPE } from '@shared/types';
import { getLogger } from '@openliri/infra/monitoring';
import {
  getYieldRegistry,
  getYieldWaitingStore,
  rebuildYieldWaitingSet,
  setActiveSubagentRunProbe,
} from '@modules/session/yield';
// B1-4 验收缝：仅用于类型标注（启动钩子的可注入实例）
import type { YieldRegistry, YieldWaitingStore } from '@modules/session/yield';
// O9/G14：把本实例的 token 追踪器注册到模块级访问器（供摘要预算等跨模块读取"父当前上下文"）
import { setUnifiedTokenTracker } from '@modules/tokenBudget';
// 阶段 A（A1-e）：yield 恢复通路（子代理结算 → 恢复父会话）
import {
  setYieldResumeHandler,
  installYieldResumer,
  replayPendingSettlements,
  // O8⑤（v7.1）：重放投递的续跑正文（模型可见标记）
  buildYieldResumePrompt,
} from '../yield';
// B1-4 验收缝：仅用于类型标注（启动钩子的可注入实例）
import type { SettlementOutbox } from '../yield/SettlementOutbox';
// 阶段 A（N-26 修复）：SelfWake 唤醒执行器（fire 时真正唤醒会话）
import { setSelfWakeResumeHandler } from '@modules/tasks';
// M-7 idle 触发续接（2026-09-22）：目标停滞时的自动续跑（识别 + 可续性校验 + 文案）
import {
  isIdleContinuationTask,
  resolveIdleContinuation,
} from '@modules/tasks';
// D2+（2026-11-14）：重启后未达终态目标的跨会话续接（启动期登记，触发走同一执行器）
import {
  isStartupGoalResumeTask,
  resolveStartupGoalResume,
} from '@modules/tasks';
import { takeIdleContinuationInstruction } from '@modules/tasks';
// D3（2026-11-14）：持久 DAG 的重启续跑（计划级；与目标续接**同一执行器**）
import {
  isStartupPlanResumeTask,
  resetStalePlanSteps,
  resolveStartupPlanResume,
} from '@modules/tasks';
// D7（2026-11-14）：`resolveToolEffect` = 计划影响预演的副作用解析（唯一事实源 tools/toolEffects）
import { getSubAgentEngine, resolveToolEffect } from '@modules/tools';
import {
  RecoveryOrchestrator,
  getLineageSize,
  rebuildSessionLineage,
  type EventLogStorage,
  type SessionGateway,
  type RecoveryReport,
  type YieldRecoveryStats,
  type PendingRecoveryStats,
} from '@modules/session';
import type { LiriEvent } from '@modules/session/types/events.js';
import { handleError } from '@openliri/infra/error';
// 2026-11-21：陈旧崩溃徽标对账（事实源 = 事件日志；见模块注释）
import {
  classifyTurnTail,
  reconcileInterruptedSessionStatuses,
} from './sessionStatusReconcile';
import {
  listNegotiationSessionIds,
  loadNegotiationState,
  clearPendingState,
  hasPendingRestoration,
} from '../services/NegotiationState.js';
import {
  projectPendingSuspensions,
  planSuspensionSettlement,
  SUSPENSION_SETTLED_STATUS_TYPE,
  type PendingSuspension,
} from '../services/pendingSuspensions.js';
import type {
  Message,
  StreamMessageOptions,
} from '@modules/session/types/message.js';
import type { ChatStreamChunk } from '@modules/runtime/api/CoreAPI.js';
import type { SessionMetadata } from '@modules/session/types/session.js';
import type { SessionCheckpoint } from '@modules/session/types/checkpoint.js';
// D3 三期（2026-11-14）：系统级续跑的门控；2026-11-16 起走用户可配版（env > 设置页 > 默认）
import { DataSessionStatus } from '@openliri/kernel';
// 2026-11-16：用户可配门控（设置页可关）—— 只取叶子模块
import { resolveFeatureGate } from '@modules/query/featureGate';
import { extractPendingToolCallsFromEvents } from '../utils/pendingToolCalls.js';
// 2026-11-20：目标续接的「纯叙事空转」闸门（判定为纯函数；取证见模块头）
import {
  NARRATION_STALL_LENGTH,
  inspectNarrationStall,
} from './narrationStallGuard';
import type { StreamingAutoCheckpoint } from '../services/StreamingAutoCheckpoint.js';
import type { KernelSessionRecoveryReport } from './kernelRuntimeProvider';
import type { SessionLifecycleManager } from '../services/SessionLifecycleManager.js';
import type { MessageService } from '../services/MessageService.js';
import type { UnifiedTokenTracker } from '@modules/tokenBudget';

const logger = getLogger('chat:manager');

/** 挂起重建的事件扫描窗口（从 tailSeq 向前回溯的事件数上限；挂起态必在未完结轮尾部） */
const PENDING_SCAN_WINDOW = 2000;

/** 本模块所需的注入依赖（跨簇共享状态仍归宿主 `ChatManager` 所有，经 getter 访问） */
export interface ChatRecoveryDeps {
  /** 会话网关（`bootstrapRecovery` 取崩溃恢复 / 派生状态重建 / 列会话） */
  getSessionGateway: () => SessionGateway;
  /** 取该会话当前最新 turn 编号（恢复器 `latestTurn` 判据） */
  getStreamMaxTurn: (sessionId: string) => Promise<number>;
  /** 本实例的 token 追踪器（注册到模块级访问器） */
  getUnifiedTracker: () => UnifiedTokenTracker;
  /** yield 恢复器是否已装配（宿主 `cleanup()` 亦读写） */
  getYieldResumerInstalled: () => boolean;
  /** 置位 yield 恢复器已装配标记（宿主 `cleanup()` 亦读写） */
  setYieldResumerInstalled: (value: boolean) => void;
  /** 保存恢复器卸载函数（宿主 `cleanup()` 亦读写） */
  setYieldResumerUninstall: (fn: (() => void) | null) => void;
  /** 流式入口（系统续跑内部消费；测试会替换宿主的实例属性） */
  streamMessage: (
    content: string,
    options?: StreamMessageOptions
  ) => AsyncGenerator<string | ChatStreamChunk, Message, unknown>;
  /** 取（或创建）会话事件日志（`rebuildTrailingTurnFromEvents` 读尾部事件） */
  getOrCreateEventLog: (sessionId: string) => EventLogStorage;
  /** 统一事件追加入口（内核 canary 路由 + 不变量校验）；缺省回退旧 EventLogStorage.append */
  appendEventChecked?: (
    sessionId: string,
    event: LiriEvent
  ) => Promise<{
    ok: boolean;
    reason?: string;
    tailSeq: number;
    correctedSeq?: number;
  }>;
  /** 会话生命周期门面（取或加载会话） */
  getSessionLifecycle: () => SessionLifecycleManager;
  /** 消息服务（重建 assistant 消息） */
  getMessageService: () => MessageService;
  /**
   * D3 三期（2026-11-14 / 2026-11-19 修正）：PDCA 启动协调器 —— 计划重启的**系统级续跑**入口。
   *
   * 必须是访问器（宿主私有字段 `_pdcaLaunch` 由 `wireChatFacades` 在构造期装配）；
   * 缺省 ⇒ 该能力回退一期消息注入并**明示**告警（0.6.x 曾因误读 deps 对象而静默失效）。
   */
  getPdcaLaunch?: () => {
    resumePlan: (input: {
      sessionId: string;
      planId: string;
      description: string;
    }) => boolean | 'frozen';
  } | null;
}

export class ChatRecovery {
  constructor(
    private readonly deps: ChatRecoveryDeps,
    private readonly kernelRecovery?: {
      recoverKernelSessions: () => Promise<KernelSessionRecoveryReport>;
      appendEventChecked?: (
        sessionId: string,
        event: LiriEvent
      ) => Promise<{
        ok: boolean;
        reason?: string;
        tailSeq: number;
        correctedSeq?: number;
      }>;
      readRecentSessionEvents?: (
        sessionId: string,
        options: {
          types?: Array<LiriEvent['type']>;
          window: number;
        }
      ) => Promise<LiriEvent[]>;
      getTurnTail?: (
        sessionId: string
      ) => Promise<Awaited<ReturnType<typeof classifyTurnTail>>>;
    }
  ) {}

  /**
   * B1-3 / B1-4（P0-2 / P0-4）：**启动期恢复装配** —— 不依赖任何用户活动。
   *
   * 顺序**不可交换**：
   * ① 装配等待集持久化端口（`YieldRegistry.setPersistence`）；
   * ② **先重建等待集**（`rebuildYieldWaitingSet`，含 `turn`）—— 否则回放时
   *    `registry.get()` 必为 undefined ⇒ 逐行 `markFailed` ⇒ 8 次后 `dropped`；
   * ③ 再装配恢复器（`_ensureYieldResumerInstalled` 内部触发 `replayPendingSettlements`）
   *    —— 此时回放才可能真正命中等待者。
   *
   * 修复前：装配只在 `streamMessage` / `sendMessage` 入口 ⇒ **无人发消息时
   * `pending` 行永不回放**（O8 台账实为"只写不生效"）。本方法由 `main.ts` 的启动
   * 序列调用（`wrapInit('YieldRecovery', ...)`）。
   *
   * B1-4 验收缝（2026-09-22）：`options` 只用于**测试注入**（临时库 / 独立实例，
   * 见 `tests/chat/bootstrapYieldRecovery.test.ts`）—— 回放链路读的是**进程级单例**，
   * 共享进程的测试若走单例就会污染真实 `~/.pyapp/data/app.db`。
   * **不传 `options` ⇒ 逐步退回原有全局单例取值，行为与装配前完全一致**
   * （`main.ts` 的现网调用点无需改动）。
   *
   * @param options 可选注入：`registry` / `store` / `outbox`（缺省取全局单例）
   */
  async bootstrapYieldRecovery(options?: {
    registry?: YieldRegistry;
    store?: YieldWaitingStore;
    outbox?: SettlementOutbox;
  }): Promise<YieldRecoveryStats> {
    const registry = options?.registry ?? getYieldRegistry();
    const store = options?.store ?? getYieldWaitingStore();
    registry.setPersistence(store);
    let restored = 0;
    try {
      restored = await rebuildYieldWaitingSet(store, registry);
      if (restored > 0) {
        logger.info('yield 等待集已重建（启动期）', { restored });
      }
    } catch (err) {
      // 重建失败不阻断启动：仅退化为"等待集为空"（与修复前一致）
      logger.warn('yield 等待集重建失败（不阻断启动）', { error: String(err) });
    }
    this.ensureYieldResumerInstalled(options?.outbox);
    // P2-7（2026-09-25）：返回统计供恢复编排层汇总（原返回 `void`；既有调用方忽略返回值即可）
    return { restored, resumerInstalled: this.deps.getYieldResumerInstalled() };
  }

  /**
   * A1 T3/T4（2026-10-05）：**挂起提问重建 + fail-closed 结算**（启动期）。
   *
   * 事实源 = **事件日志投影**（`chat/services/pendingSuspensions.ts`，Q1 裁定①）；
   * `~/.pyapp/data/negotiation/*.json` 仅作**廉价索引**缩小扫描范围（Q2「接线并对齐」）。
   *
   * 启动期**必无 live 恢复通道**（`pendingInteractions` 是纯内存 Map，随进程丢失）⇒
   * 对投影出的每一项做**明确结算**（落盘 `assistant/status` 结算标记 + 清空挂起态），
   * **绝不静默挂起**（spec §4.3 / CS03-002）。幂等：结算标记随事件落盘 ⇒ 二次启动视为已解析。
   */
  async bootstrapPendingRecovery(): Promise<PendingRecoveryStats> {
    const stats: PendingRecoveryStats = {
      scanned: 0,
      pendingFound: 0,
      settled: 0,
      failures: 0,
    };
    for (const sessionId of listNegotiationSessionIds()) {
      stats.scanned++;
      try {
        const state = loadNegotiationState(sessionId);
        // 索引粗筛：只处理"曾声称有挂起"的会话（权威判定仍由事件投影给出）
        if (!hasPendingRestoration(state)) continue;
        const pendingTypes: Array<LiriEvent['type']> = [
          'turn/start',
          'turn/end',
          'assistant/question',
          'user/message',
          'assistant/status',
        ];
        let events: LiriEvent[];
        if (this.kernelRecovery?.readRecentSessionEvents) {
          events = await this.kernelRecovery.readRecentSessionEvents(
            sessionId,
            { types: pendingTypes, window: PENDING_SCAN_WINDOW }
          );
        } else {
          const log = this.deps.getOrCreateEventLog(sessionId);
          const tailSeq = await log.getTailSeq();
          // 只读尾部窗口：挂起态必在**未完结轮尾部**（投影按尾轮判定）
          events = await log.read({
            fromSeq: Math.max(1, tailSeq - PENDING_SCAN_WINDOW),
            types: pendingTypes,
          });
        }
        const pending = projectPendingSuspensions(events, {
          sessionId,
          timeoutMs: state.timeoutMs,
        });
        stats.pendingFound += pending.length;
        for (const item of pending) {
          await this.settleSuspension(sessionId, item);
          stats.settled++;
        }
        // 对齐（Q2）：事件投影为事实源；读成功 ⇒ 无残留挂起
        clearPendingState(state);
      } catch (err) {
        stats.failures++;
        await handleError(err, {
          module: 'chat:manager',
          action: 'bootstrapPendingRecovery',
        });
      }
    }
    if (stats.scanned > 0) {
      logger.info('挂起提问重建完成（启动期）', stats);
    }
    return stats;
  }

  /**
   * fail-closed 结算一条挂起提问：落盘 `assistant/status`（`statusType=suspension_settled`）
   * 作为**结构化结算标记** —— 前端可见（可观测），且投影据此视为已解析（幂等）。
   */
  private async settleSuspension(
    sessionId: string,
    item: PendingSuspension
  ): Promise<void> {
    const plan = planSuspensionSettlement(item, Date.now());
    const event: LiriEvent = {
      type: 'assistant/status',
      schemaVersion: 1,
      seq: 0, // 由 EventLogStorage.append 原子分配
      time: Date.now(),
      sessionId,
      data: {
        content: plan.content,
        statusType: SUSPENSION_SETTLED_STATUS_TYPE,
        questionId: plan.questionId,
      },
    };
    const appendChecked =
      this.kernelRecovery?.appendEventChecked ?? this.deps.appendEventChecked;
    const result = appendChecked
      ? await appendChecked(sessionId, event)
      : await this.deps.getOrCreateEventLog(sessionId).append(event);
    if (!result.ok) {
      throw new Error(
        `挂起结算事件落盘失败（${result.reason}）：sessionId=${sessionId} questionId=${plan.questionId}`
      );
    }
    logger.info('挂起提问已结算（fail-closed）', {
      sessionId,
      questionId: plan.questionId,
      expired: plan.expired,
    });
  }

  /**
   * P2-7（2026-09-25）：**恢复编排入口** —— 启动期用**一个入口**替代分散装配。
   *
   * 顺序与失败语义由 `RecoveryOrchestrator` 负责
   * （`sessionCrash → [sessionState] → yieldRecovery → lineage`）；本方法只**组装端口**并输出报告。
   *
   * 修复前：yield 侧由 `main.ts` 单独装配、session 崩溃恢复内联在（**懒调用**的）
   * `gateway.initialize()` 内、lineage 不重建 ⇒ 时机不对称，且没有一处能回答
   * "本次启动重建了什么、失败了几项"。
   *
   * @param opts.rebuildState 是否执行会话派生状态全量重建（默认 `false`，避免拖慢启动）
   */
  async bootstrapRecovery(opts?: {
    rebuildState?: boolean;
  }): Promise<RecoveryReport> {
    try {
      await this.kernelRecovery?.recoverKernelSessions();
    } catch (err) {
      logger.warn('新内核会话启动恢复失败（不阻断启动）', {
        error: String(err),
      });
    }
    const gateway = this.deps.getSessionGateway();
    // 2026-11-21（真机 52 paused / 4 error）：先对账**历史遗留**的陈旧崩溃徽标 ——
    // 逐条核对 `events.jsonl` 后这些会话的最后一个 turn 均已闭合，徽标是旧口径的产物。
    // 只收「正常收尾 ⇒ active / 等待审批 ⇒ requires_action」，失败/可续原因保持原状；失败不阻断启动。
    try {
      const stats = await reconcileInterruptedSessionStatuses({
        gateway,
        getOrCreateEventLog: (sid) => this.deps.getOrCreateEventLog(sid),
        getTurnTail: this.kernelRecovery?.getTurnTail,
      });
      if (stats.kept > 0) {
        logger.debug('会话状态对账：仍有在飞/不适用会话', {
          reconciled: stats.reconciled,
          kept: stats.kept,
        });
      }
    } catch (err) {
      logger.warn('会话状态对账失败（不阻断启动）', { error: String(err) });
    }
    const orchestrator = new RecoveryOrchestrator({
      sessionCrash: { recover: () => gateway.recoverAfterCrash() },
      sessionState: { rebuild: (o) => gateway.rebuildDerivedState(o) },
      yieldRecovery: { bootstrap: () => this.bootstrapYieldRecovery() },
      pendingRecovery: { bootstrap: () => this.bootstrapPendingRecovery() },
      lineage: {
        describe: () => ({ size: getLineageSize() }),
        // P3-1（2026-09-26，裁定 A）：**启动期从盘重建血缘** —— 数据源 = 会话 `metadata.parentSessionId`
        //（由 fork 写入，已有持久化）。⚠️ 必须 `includeTemporary: true`：血缘判定与"是否显示在
        //  历史列表"无关，漏掉 temporary 会让这些会话重启后失去祖先链（静默的部分失效）。
        rebuild: async () => {
          const sessions = await gateway.listSessions({
            includeTemporary: true,
          });
          return rebuildSessionLineage(
            sessions.map((session) => ({
              id: session.id,
              parentSessionId: session.metadata?.parentSessionId ?? null,
            }))
          );
        },
      },
    });
    return orchestrator.bootstrap(opts);
  }

  /**
   * 阶段 A（A1-e）：装配 yield 恢复器（幂等）。
   *
   * 恢复 = 「子代理全部结算 → 内部消费一次 `streamMessage`，让父会话继续」：
   * - **内部消费**：不依赖 HTTP 请求/SSE 传输层——落盘与事件写入由 `streamMessage`
   *   内部完成（`_finalizeStreamMessage` 等），前端下次打开会话即可见完整续跑结果；
   * - 注入内容带 `metadata.systemResume = true`，供上层区分"系统续跑"与用户消息；
   * - `hasActiveRuns`（B1/O1-2）取**子代理引擎 run 台账的会话级**判据：原实现恒 `false`，
   *   使得"同轮并发两批次"时第一批收口即恢复（第二批仍在跑）；改为 `true` 恒真又会把
   *   其他会话的在途 run 算成本会话的 ⇒ 只有按会话取值才既不早恢复也不永久等待。
   *
   * B1-4 验收缝（2026-09-22）：`outbox` 仅用于**参数透传**（测试注入临时台账，
   * 避免回放落到真实 `~/.pyapp/data/app.db`）。不传 ⇒ `replayPendingSettlements`
   * 走其自身默认值（全局单例），行为不变；置位逻辑（`_yieldResumerInstalled`）不变。
   */
  ensureYieldResumerInstalled(outbox?: SettlementOutbox): void {
    if (this.deps.getYieldResumerInstalled()) return;
    this.deps.setYieldResumerInstalled(true);

    setYieldResumeHandler(({ sessionId, reason }) =>
      this.resumeSessionInternally(
        sessionId,
        // O8⑤（v7.1）：重放投递的续跑正文带**模型可见**标记（原来只进 metadata ⇒ 模型不可见）
        buildYieldResumePrompt(reason),
        { systemResume: true, yieldReason: reason }
      )
    );

    // 阶段 A（N-26 修复）：SelfWake 原为"空唤醒"（只 markFired、会话不继续），
    // 现复用同一续跑实现 —— `sleep_for` / `wake_on` 到点后会话真正被唤醒。
    setSelfWakeResumeHandler(async ({ sessionId, kind, taskId, reason }) => {
      // M-7 idle 触发续接（2026-09-22）：目标停滞（`blocked`）时的自动续跑。
      // 与"睡醒续跑"**共用同一执行器**，但提示词取 `goalTemplates.continue_goal`
      //（M-7 单一来源），并多两道闸门：
      // ① 目标**仍可续**（`resolveIdleContinuation`：仍 `blocked` 且 streak 未变）——
      //    已完成 / 触顶 / 判停 / 期间又有新结算 ⇒ 该唤醒作废（no-op）；
      // ② 会话**此刻确实空闲**（无在途子代理 run）—— 与 yield 登记守卫同源判据。
      // 注：账户级串行由 `ChatOrchestrator` 的会话 mutex 保证（同会话 turn 不会交错）。
      // D2+（2026-11-14）：重启续接 —— 与 idle 续接**共用执行器与模板**，闸门不同：
      // ① 目标仍存在、非终态、归属会话一致，且 `updatedAt` 未变（期间已有推进 ⇒ 陈旧唤醒作废）；
      // ② 会话此刻确实空闲（与 idle 同一判据）。
      // D3（2026-11-14）：计划级重启续接 —— 闸门与目标续接同源（仍可续 / 会话空闲），
      // 差别只在"续跑内容"：注入计划剩余步骤指令，并要求不新建计划。
      if (isStartupPlanResumeTask(taskId)) {
        const target = await resolveStartupPlanResume({
          taskId,
          resolveEffect: (name) => resolveToolEffect(name)?.sideEffect,
        });
        if (!target || target.sessionId !== sessionId) {
          logger.info(
            '计划重启续接跳过：计划已不可续（终态 / 陈旧唤醒 / 会话不符）',
            { sessionId, taskId }
          );
          return { ok: false, error: 'plan_not_resumable' };
        }
        if (hasActiveRuns(sessionId)) {
          logger.info('计划重启续接跳过：会话仍忙（有在途子代理 run）', {
            sessionId,
            planId: target.planId,
          });
          return { ok: false, error: 'session_busy' };
        }
        // D3 三期（2026-11-14）：`PLAN_SYSTEM_RESUME` 开 ⇒ 交给执行器**采纳既有计划**；
        // 未装配 coordinator / 会话忙 / launcher 不可用 ⇒ 回退一期消息注入（不静默丢唤醒）。
        // 2026-11-16：改读用户可配门控（设置页「计划续跑走执行器」可关；env 优先）。
        if (resolveFeatureGate('PLAN_SYSTEM_RESUME')) {
          // 2026-11-19（真机验证发现）：此前读的是 `(this.deps as …)._pdcaLaunch` —— 但 `deps`
          // 是 `buildChatManagerHelpers` 传入的**纯访问器对象**（不是 ChatManager 实例），
          // 该字段恒为 undefined ⇒ 系统级续跑**从未真正启动**（默认开也一直静默回退消息注入）。
          // 改为经注入的访问器取协调器，缺失时**明示**告警（不再静默）。
          const coordinator = this.deps.getPdcaLaunch?.();
          if (!coordinator) {
            logger.warn(
              '计划重启续接：PDCA 启动协调器未装配（getPdcaLaunch 缺省），回退消息注入',
              { sessionId, planId: target.planId }
            );
          }
          const resumed =
            coordinator?.resumePlan({
              sessionId,
              planId: target.planId,
              description: target.description,
            }) ?? false;
          if (resumed === 'frozen') {
            // P3-3：影子模式只记录不执行；视为已处理，**不得**回退消息注入
            logger.info('计划重启续接：影子模式冻结（只记录不执行）', {
              sessionId,
              planId: target.planId,
            });
            return { ok: true };
          }
          if (resumed) {
            logger.info('计划重启续接：系统级续跑已交给 PDL', {
              sessionId,
              planId: target.planId,
            });
            return { ok: true };
          }
          logger.warn('计划重启续接：系统级续跑未启动，回退消息注入', {
            sessionId,
            planId: target.planId,
          });
        }
        // 2026-11-19（真机验证修复）：**只有走一期消息注入时才复位**崩溃残留的 `running` 步。
        // 系统级续跑由 `PlanDrivenLoop._adoptExistingPlan` 自行复位；若在此处提前复位，
        // 计划会变成「running 但没有 running 步骤」⇒ 下次重启被 ghost-plan 防御置 aborted。
        const resetSteps = await resetStalePlanSteps({ planId: target.planId });
        logger.info('计划重启续接执行', {
          sessionId,
          planId: target.planId,
          resetSteps,
        });
        // 指令经 `resumeSessionInternally → streamMessage` 作为用户消息落盘
        //（§1.6「模型可见 ⇔ 已落盘」；不新建事件类型）
        return this.resumeSessionInternally(sessionId, target.instruction, {
          systemResume: true,
          planId: target.planId,
        });
      }
      if (isStartupGoalResumeTask(taskId)) {
        const target = await resolveStartupGoalResume({ taskId });
        if (!target || target.sessionId !== sessionId) {
          logger.info(
            '目标重启续接跳过：目标已不可续（终态 / 陈旧唤醒 / 会话不符）',
            {
              sessionId,
              taskId,
            }
          );
          return { ok: false, error: 'goal_not_continuable' };
        }
        if (hasActiveRuns(sessionId)) {
          logger.info('目标重启续接跳过：会话仍忙（有在途子代理 run）', {
            sessionId,
            goalId: target.goalId,
          });
          return { ok: false, error: 'session_busy' };
        }
        logger.info('目标重启续接执行', {
          sessionId,
          goalId: target.goalId,
          streak: target.streak,
        });
        // 2026-11-20：空转闸门 —— 连续纯叙事（只说不做）达阈值 ⇒ **不再注入**「继续」，
        // 改为落一条可见提示等待人工确认（取证：长连击从不以工具调用结束，见 narrationStallGuard）
        const stall = await this.inspectNarrationStall(sessionId);
        if (stall.stalled) {
          logger.warn('目标重启续接暂停：连续纯叙事（空转），等待人工确认', {
            sessionId,
            goalId: target.goalId,
            narrationRun: stall.run,
            threshold: NARRATION_STALL_LENGTH,
          });
          await this.appendNarrationStallNotice(sessionId, stall.run);
          return { ok: false, error: 'narration_stall' };
        }
        // 与 idle 续接同源：渲染与落盘成对（`goal/injected{channel:'user_message'}`），
        // 返回正文即注入正文（§1.6 红线：模型看到了什么必须可重建）。
        const continuationText = await takeIdleContinuationInstruction({
          sessionId,
          goalId: target.goalId,
          objective: target.objective,
          streak: target.streak,
          realignToObjective: target.updatedReason === 'manual',
        });
        return this.resumeSessionInternally(sessionId, continuationText, {
          systemResume: true,
          goalId: target.goalId,
          idleContinuation: true,
        });
      }
      if (isIdleContinuationTask(taskId)) {
        const target = await resolveIdleContinuation({ taskId });
        if (!target) {
          logger.info('目标空闲续接跳过：目标已不可续（终态 / 陈旧唤醒）', {
            sessionId,
            taskId,
          });
          return { ok: false, error: 'goal_not_continuable' };
        }
        if (hasActiveRuns(sessionId)) {
          logger.info('目标空闲续接跳过：会话仍忙（有在途子代理 run）', {
            sessionId,
            goalId: target.goalId,
          });
          return { ok: false, error: 'session_busy' };
        }
        logger.info('目标空闲续接执行', {
          sessionId,
          goalId: target.goalId,
          streak: target.streak,
        });
        // 2026-11-20：空转闸门（与重启续接同源判据）—— 连续纯叙事达阈值 ⇒ 停止自动续跑
        const stall = await this.inspectNarrationStall(sessionId);
        if (stall.stalled) {
          logger.warn('目标空闲续接暂停：连续纯叙事（空转），等待人工确认', {
            sessionId,
            goalId: target.goalId,
            narrationRun: stall.run,
            threshold: NARRATION_STALL_LENGTH,
          });
          await this.appendNarrationStallNotice(sessionId, stall.run);
          return { ok: false, error: 'narration_stall' };
        }
        // B2-2 / X2（2026-09-23）：续接指令是**模型可见输入**（下方作为 user 消息注入）
        // ⇒ 渲染与落 `goal/injected{channel:'user_message'}` **成对**且**先落盘**，
        // 返回的正文即注入正文（§1.6 红线：模型看到了什么必须可重建）。
        // B2-2 / X4（2026-09-23）：`updated_reason === 'manual'`（目标被 PATCH 显式改过）
        // ⇒ 续接改用 `objective_updated`（重新对齐新目标），而非 `continue_goal`。
        // 判定只看**枚举原因码**，不看 objective 文案（CS02）。
        const continuationText = await takeIdleContinuationInstruction({
          sessionId,
          goalId: target.goalId,
          objective: target.objective,
          streak: target.streak,
          realignToObjective: target.updatedReason === 'manual',
        });
        return this.resumeSessionInternally(sessionId, continuationText, {
          systemResume: true,
          goalId: target.goalId,
          idleContinuation: true,
        });
      }
      return this.resumeSessionInternally(
        sessionId,
        '你此前挂起的等待条件已满足，请继续未完成的任务（系统自动唤醒，无需用户确认）。',
        { systemResume: true, selfWakeKind: kind, selfWakeReason: reason }
      );
    });

    const hasActiveRuns = (sessionId: string): boolean =>
      getSubAgentEngine().hasActiveAgentForSession(sessionId);

    // B1/O1-3（A10 修断链）：同一判据供 yield 登记守卫使用——无在途 run 时拒绝登记，
    // 否则"模型无子代理却调 sessions_yield"会登记永久等待（结算通知永不触发）。
    setActiveSubagentRunProbe(hasActiveRuns);
    // O9/G14：注册 token 追踪器（本装配点每次 streamMessage/sendMessage 都会走到，幂等）
    setUnifiedTokenTracker(this.deps.getUnifiedTracker());

    this.deps.setYieldResumerUninstall(
      installYieldResumer({
        hasActiveRuns,
        latestTurn: (sid) => this.deps.getStreamMaxTurn(sid),
      })
    );

    // O8（B5）：装配后**回放**未确认送达的结算信号（崩溃点落在"已结算 → 已恢复"之间）
    // 带 `restored: true` 重投；失败不影响装配本身
    void replayPendingSettlements(
      {
        hasActiveRuns,
        latestTurn: (sid) => this.deps.getStreamMaxTurn(sid),
      },
      outbox
    ).catch((err) => {
      logger.warn('结算信号回放失败', { error: String(err) });
    });
  }

  /**
   * 2026-11-20：**空转闸门** —— 读取会话消息，判定尾部的「连续纯叙事」条数。
   *
   * 判据与"读取失败即放行"的降级都在 `narrationStallGuard.inspectNarrationStall`
   * （可注入读者 ⇒ 有单测覆盖）；本方法只负责接 `gateway.getMessages` 与日志。
   */
  private async inspectNarrationStall(
    sessionId: string
  ): Promise<{ stalled: boolean; run: number }> {
    return inspectNarrationStall({
      sessionId,
      readMessages: (sid) => this.deps.getSessionGateway().getMessages(sid),
      onReadError: (sid, err) => {
        // @ignore-catch 诊断读取失败不应阻断重启/idle 续接；按"未触发"继续原流程（CS03）
        logger.warn('空转判定读取会话消息失败，按未触发处理', {
          sessionId: sid,
          error: String(err),
        });
      },
    });
  }

  /**
   * 2026-11-20：空转暂停时向会话落一条**用户可见**提示。
   *
   * 走 `assistant/status` 事件（既有"富状态块"，`eventPayloads` 明确标注
   * **不参与 meaningful 判断、仅作 UI 装饰层**）：
   * - 不写成 assistant 消息 —— 那会进入下一轮模型上下文，等于又给它一段"继续自述"的素材；
   * - 仍满足「模型可见 ⇔ 已落盘」的逆向要求：用户看到的东西有事件可重建。
   * 落盘失败不改变返回值（调用方仍返回 `narration_stall`），但必须留日志。
   */
  private async appendNarrationStallNotice(
    sessionId: string,
    run: number
  ): Promise<void> {
    const event: LiriEvent = {
      type: 'assistant/status',
      schemaVersion: 1,
      seq: 0, // 由 EventLogStorage.append 原子分配
      time: Date.now(),
      sessionId,
      data: {
        content:
          `⏸ 目标自动续跑已暂停：最近连续 ${run} 轮只有文字自述、没有实际工具调用` +
          `（阈值 ${NARRATION_STALL_LENGTH}）。请确认下一步后手动继续，或直接结束该目标。`,
        statusType: STATUS_TYPE.GOAL_NARRATION_STALL,
      },
    };
    try {
      const appendChecked =
        this.kernelRecovery?.appendEventChecked ?? this.deps.appendEventChecked;
      const result = appendChecked
        ? await appendChecked(sessionId, event)
        : await this.deps.getOrCreateEventLog(sessionId).append(event);
      if (!result.ok) {
        logger.warn('空转暂停提示落盘失败', {
          sessionId,
          reason: result.reason,
        });
      }
    } catch (err) {
      // @ignore-catch 提示落盘失败不影响"已暂停"这一事实；只记录，避免吞掉语义
      logger.warn('空转暂停提示落盘异常', { sessionId, error: String(err) });
    }
  }

  /**
   * 阶段 A：系统续跑一次会话（内部消费 `streamMessage`，不依赖 HTTP/SSE；
   * 落盘与事件写入由 `streamMessage` 内部完成）。
   *
   * 供两条通路共用：yield 恢复（`YieldResumer`）与 SelfWake 唤醒（`SelfWakeService.fire`）。
   */
  private async resumeSessionInternally(
    sessionId: string,
    content: string,
    metadata: Record<string, unknown>
  ): Promise<{ ok: boolean; error?: string }> {
    // 会话准入闸门：系统续跑/自唤醒/计划续跑都属于后台来源，会话在等审批时不得进入
    const { inspectSessionAdmission } =
      await import('../services/sessionAdmission.js');
    const admission = await inspectSessionAdmission(sessionId, 'background');
    if (!admission.admissible) {
      logger.info('系统续跑跳过：会话正在等待审批', {
        sessionId,
        metadata,
        pendingApprovals: admission.pendingApprovals,
      });
      return { ok: false, error: AWAITING_APPROVAL_FINISH_REASON };
    }
    let result: { ok: boolean; error?: string };
    try {
      const generator = this.deps.streamMessage(content, {
        sessionId,
        metadata,
      });
      for await (const chunk of generator) {
        void chunk; // 丢弃：落盘与事件写入由 streamMessage 内部完成
      }
      result = { ok: true };
    } catch (err) {
      result = { ok: false, error: String(err) };
    }

    // 阶段 A（遗留项 2 · 前端实时可见性）：系统续跑内部消费 `streamMessage`，
    // 不走 HTTP/SSE 传输层 —— 前端无从得知会话已在后台续跑。此处按
    // `project:auto_created` 同款模式广播，前端命中当前打开会话时重拉消息，
    // 用户无需操作即可见续跑结果；失败时同样广播（中途异常也可能已落盘部分内容）。
    try {
      const { broadcastEvent } = await import('@modules/infrastructure');
      broadcastEvent('session:continued', { id: sessionId, ok: result.ok });
      logger.info('系统续跑：SSE 广播完成', { sessionId, ok: result.ok });
    } catch (e) {
      // 广播失败不影响主流程，也不得违反本方法「不抛异常」的调用契约
      logger.warn('系统续跑 SSE 广播失败', {
        sessionId,
        error: (e as Error)?.message ?? String(e),
      });
    }
    return result;
  }

  /**
   * M2-T2.1（2026-08-31）：无自动检查点时从 events.jsonl 尾部重建未完成 turn。
   *
   * 对齐 openworker `_unanswered_trailing_tool_calls` 语义：
   *   1. answered = 已有 tool/result 或 tool/canceled 终态的工具（已答项不重复执行）
   *   2. 从事件尾部向前扫 assistant/tool_call，遇 user/message 停止（新对话边界）
   *   3. 返回 gateway 消息（LLM 上下文）+ answered 集合；尾部无未完成工具 → null
   *
   * 场景：审批时引擎已停止/进程已重启（无自动检查点落盘），
   * 审批答复到达后从持久化事件日志恢复续跑。
   */
  async rebuildTrailingTurnFromEvents(
    sessionId: string
  ): Promise<Awaited<ReturnType<StreamingAutoCheckpoint['restore']>>> {
    let events: LiriEvent[];
    if (this.kernelRecovery?.readRecentSessionEvents) {
      events = await this.kernelRecovery.readRecentSessionEvents(sessionId, {
        window: 3000,
      });
      if (events.length === 0) return null;
    } else {
      const log = this.deps.getOrCreateEventLog(sessionId);
      const tailSeq = await log.getTailSeq();
      if (tailSeq <= 0) return null;
      events = await log.read({
        fromSeq: Math.max(1, tailSeq - 3000 + 1),
        limit: 3000,
      });
      if (events.length === 0) return null;
    }

    // answered：已有终态（result/canceled）的工具——已答项不重复执行
    const { pending, answered } = extractPendingToolCallsFromEvents(events);
    if (pending.length === 0) {
      logger.info('M2: events 尾部无未完成工具，跳过重建', { sessionId });
      return null;
    }

    // 上下文消息：gateway 已落盘消息（写前持久化保证 tool_call 消息已入投影）
    const session = await this.deps
      .getSessionLifecycle()
      .getOrLoadSession(sessionId);

    // 极端崩溃（tool_call 消息未落盘）：尾部无匹配未答工具 → 注入重建消息，
    // 使 resumeStream 的 remainingToolCalls 提取（按 metadata.tool_calls 扫描）能命中
    const hasPendingToolCalls = session.messages.some((m) => {
      if (m.role !== 'assistant' || !m.metadata?.tool_calls) return false;
      const tcs = m.metadata.tool_calls as Array<{ id?: string }>;
      return tcs.some(
        (tc) => tc.id && pending.some((p) => p.toolCallId === tc.id)
      );
    });
    if (!hasPendingToolCalls) {
      const firstPending = pending[0];
      const rebuilt = this.deps.getMessageService().createAssistantMessage('', {
        sessionId,
      }) as unknown as Message;
      rebuilt.id =
        firstPending.messageId ?? `msg-${sessionId}-rebuild-${Date.now()}`;
      rebuilt.createdAt = new Date();
      rebuilt.updatedAt = new Date();
      rebuilt.metadata = {
        tool_calls: pending.map((p) => ({
          id: p.toolCallId,
          type: 'function',
          function: { name: p.name, arguments: JSON.stringify(p.args ?? {}) },
        })),
      };
      session.messages = [...session.messages, rebuilt];
    }

    logger.info('M2: 无检查点，从 events 尾部重建未完成 turn', {
      sessionId,
      eventCount: events.length,
      answeredCount: answered.size,
      pendingCount: pending.length,
      rebuilt: !hasPendingToolCalls,
    });

    return {
      checkpoint: {
        ...({} as SessionCheckpoint),
        id: 'events-rebuild',
        sessionId,
        createdAt: Date.now(),
        messages: session.messages,
        metadata: {} as SessionMetadata,
        state: DataSessionStatus.ACTIVE,
      },
      stepIndex: 0,
      completedToolCallIds: Array.from(answered),
      generatorState: { toolTurnCount: 0, llmCallCount: 0 },
    };
  }
}
