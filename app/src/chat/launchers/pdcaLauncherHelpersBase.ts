// MIT License
// Copyright (c) 2026 190615273@qq.com

/**
 * PdcaLauncher 私有辅助基类（自 PdcaLauncher.ts 按职责拆分）。
 */

import { getLogger } from '@openliri/infra/monitoring';
import { handleError } from '@openliri/infra/error';
import { getOTelTracing } from '@openliri/infra/monitoring/otel';
import { resolveDataDir } from '@openliri/infra/environment';
import { configManager } from '@openliri/infra/config';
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

const logger = getLogger('chat:pdcaLauncher');

export abstract class PdcaLauncherHelpersBase {
  protected readonly deps: PdcaLauncherDeps;

  constructor(deps: PdcaLauncherDeps) {
    this.deps = deps;
  }

  /**
   * 依赖阻断结果回灌（自 `launch()` 原样外移，P3-2，2026-11-17）。
   * 仅在有被阻断步骤时落一条助手消息（模型可见）；写入失败不改任务终态。
   */
  protected _persistBlockedStepsNotice(
    sessionId: string,
    taskId: string,
    result: PlanDrivenLoopResult
  ): void {
    if (result.blockedSteps.length === 0) return;
    try {
      this.deps.persistMessage(
        sessionId,
        this.deps.messageService.createAssistantMessage(
          `⛔ 依赖阻断：${result.blockedSteps.length} 步未执行\n${result.blockedSteps
            .map((b) => `- ${b.description}：${b.reason}`)
            .join('\n')}`,
          {
            sessionId,
            metadata: {
              taskId,
              isTaskMessage: true,
              taskType: 'pdca-progress',
            },
          }
        )
      );
    } catch (error) {
      // @ignore-catch：回灌消息写入失败**不得**改变任务终态（下方 catch 会把任务误标 failed）
      logger.warn('依赖阻断回灌消息写入失败', {
        sessionId,
        taskId,
        blocked: result.blockedSteps.length,
        error: error instanceof Error ? error.message : String(error),
      });
    }
  }

  /**
   * demand 会话的 PDL 交付回执（自 `launch()` 原样外移，P3-2，2026-11-17）。
   * 非 demand 直接返回（与原 `if (opts?.demand)` 同义）。
   */
  protected _persistPlanLoopDemandDelivery(input: {
    demand: boolean | undefined;
    taskId: string;
    sessionId: string;
    paused: boolean;
    aborted: boolean;
    budgetExhausted: boolean;
    result: PlanDrivenLoopResult;
    text: string;
  }): void {
    const {
      demand,
      taskId,
      sessionId,
      paused,
      aborted,
      budgetExhausted,
      result,
    } = input;
    if (!demand) return;
    persistDemandDeliveryText({
      taskId,
      sessionId,
      phase: paused
        ? 'stage_awaiting_approval'
        : aborted
          ? 'abort'
          : budgetExhausted || result.failedSteps > 0
            ? 'failed'
            : 'completed',
      text: input.text,
    });
  }

  /**
   * PDL 步骤进度回写（自 `launch()` 原样外移，P3-2，2026-11-17）。
   *
   * P0-E：百分比档位节流——仅在进度跨越 25%/50%/75%/完成 时回写一条对话消息，
   * 长任务最多 4 条（跳过 0% 首条），既保证 PDCA 过程可见又不刷屏。
   * 频率说明：onStepProgress 每步仅回调 1~2 次（markStepRunning + 步骤结束），
   * 本身为低频；档位节流在此基础上进一步限制消息条数，无性能/卡顿风险。
   *
   * 节流状态 `lastReportedBucket` 由本方法闭包持有（与内联版同一生命周期：每次 launch 一次）。
   */
  protected _createStepProgressReporter(
    sessionId: string,
    taskId: string
  ): (progress: PlanProgress) => void {
    let lastReportedBucket = -1;
    return (progress) => {
      // 详细日志：记录每次进度回调的原始数据 + 档位计算（total/isDone/bucket/lastReportedBucket）
      const total = progress.total || progress.completed;
      // LRO-12（2026-10-26）：**报完成必须有产物支撑** —— 步骤全打勾但零产物时
      // `percent` 被产物门压住（`artifactGated`），不得据此宣布"PDCA 执行完成"。
      // 2026-11-02（根因修复）：**"步骤跑完" ≠ "目标达成"** —— 必须同时满足
      // 无失败/无未执行、达成步数=总步数、且未被产物门压住。此前只看
      // `percent >= 100`，导致 5 步全部自述"信息不足/阻塞"仍播报"执行完成"。
      const isDone =
        progress.percent >= 100 &&
        progress.failed === 0 &&
        progress.cancelled === 0 &&
        progress.completed === total &&
        // 2026-12-11：步骤打勾但**没有结论标记**（未证实达成）同样不得宣布完成 ——
        // 模型忘写 `[STEP_STATUS]` 是常见形态，旧口径会把"没证实"当"已完成"。
        (progress.unverified ?? 0) === 0 &&
        !progress.artifactGated;
      const bucket = isDone
        ? 4
        : Math.min(3, Math.floor((progress.completed / total) * 4));
      logger.info('PlanDrivenLoop 进度回调', {
        sessionId,
        ...progress,
        computed: {
          total,
          isDone,
          bucket,
          lastReportedBucket,
          // 对比校验：LRO-12 后 `percent` 受产物门约束 ⇒ pctDiff>0 表示
          // "有完成步零产物"（gate），**不再**是计算链路分歧；无产物门时仍应一致
          derivedPct:
            total > 0 ? Math.round((progress.completed / total) * 100) : 0,
          pctDiff:
            progress.percent !== undefined
              ? Math.round(
                  (progress.completed / (total > 0 ? total : 1)) * 100
                ) - progress.percent
              : null,
          pctAligned:
            progress.percent !== undefined &&
            Math.round((progress.completed / (total > 0 ? total : 1)) * 100) ===
              progress.percent,
        },
      });
      try {
        if (total <= 0) {
          logger.warn('PlanDrivenLoop 进度跳过：total<=0', {
            sessionId,
            total,
            completed: progress.completed,
          });
          return;
        }
        // 跳过 0% 首条（markStepRunning 触发，completed=0 时无进展意义）
        if (progress.completed <= 0) return;
        if (bucket <= lastReportedBucket) return;
        lastReportedBucket = bucket;
        logger.info('PlanDrivenLoop 档位切换，触发进度消息回写', {
          sessionId,
          bucket,
          completed: progress.completed,
          total,
          isDone,
          pct: progress.percent,
        });
        // LRO-12（2026-10-26）：正文用**产物门后的 percent**（不再自算 completed/total）
        const pct = progress.percent;
        const failedNote =
          progress.failed > 0 ? `，${progress.failed} 步未达成` : '';
        // 2026-11-02：因空转熔断/依赖阻断**未执行**的步骤也要如实出现
        const skippedNote =
          progress.cancelled > 0 ? `，${progress.cancelled} 步未执行` : '';
        // 步骤都打勾但零产物 ⇒ 如实说明"进度不计"，避免用户以为卡死
        const gatedNote = progress.artifactGated
          ? '（本任务尚未产出任何产物，进度不计）'
          : '';
        // 2026-12-11：未提供结论标记的步骤（未证实达成）—— 不阻断进度，但不得宣称完成
        const unverifiedNote =
          (progress.unverified ?? 0) > 0
            ? `，${progress.unverified} 步未证实达成（未提供结论标记）`
            : '';
        const summary = isDone
          ? `PDCA 执行完成：${progress.completed}/${total} 步${failedNote}`
          : `⚠️ PDCA 未完全达成：${progress.completed}/${total} 步达成${failedNote}${skippedNote}${unverifiedNote}（进度 ${pct}%）${gatedNote}`;
        // P2-3（2026-11-28，真机 `session_mwz477wj251057474e`）：计划终态按结果回写会话状态 ——
        // 否则上一轮熔断留下的 `error` 徽标会永久挂住（该轮 PDCA 3/3 完成，会话仍显示 error）。
        // 中间进度（未终态）返回 undefined ⇒ 不带该字段 ⇒ 不改状态。
        const terminalReason = planTerminalReason({
          isDone,
          failed: progress.failed,
        });
        this.deps.persistMessage(
          sessionId,
          this.deps.messageService.createAssistantMessage(
            `${isDone ? '✅ ' : ''}${summary}`,
            {
              sessionId,
              metadata: {
                taskId,
                isTaskMessage: true,
                taskType: 'pdca-progress',
                ...(terminalReason
                  ? { terminationReason: terminalReason }
                  : {}),
              },
            }
          )
        );
      } catch (error) {
        // 进度回写失败不影响循环（@ignore-catch）——P2-C：空 catch 无日志，
        // 失败静默；补 warn 留痕，使进度回写故障可观测
        logger.warn('PDCA 进度回写失败', {
          sessionId,
          taskId,
          completed: progress.completed,
          total,
          bucket,
          error: error instanceof Error ? error.message : String(error),
        });
      }
    };
  }

  /**
   * LRO-11：回写"本次执行模式"的**用户可见**消息（失败不影响编排）。
   *
   * 与 `onStepProgress` 的档位消息同通道（`isTaskMessage` + `taskType`），前端按类型渲染。
   */
  protected _persistModeHint(
    sessionId: string,
    taskId: string,
    mode: 'simple' | 'decomposed' | 'direct'
  ): void {
    try {
      this.deps.persistMessage(
        sessionId,
        this.deps.messageService.createAssistantMessage(
          formatPdcaModeHint(mode),
          {
            sessionId,
            metadata: {
              taskId,
              isTaskMessage: true,
              taskType: 'pdca-mode',
            },
          }
        )
      );
    } catch (error) {
      // @ignore-catch — 提示消息回写失败不影响编排执行
      logger.warn('PDCA 执行模式提示回写失败', {
        sessionId,
        taskId,
        mode,
        error: error instanceof Error ? error.message : String(error),
      });
    }
  }

  /**
   * P0-5（2026-11-06）：写一条**用户可见**的任务终态回执（**不设** `isTaskMessage`）。
   *
   * 与 `_persistModeHint` / 步骤消息的区别：那些是任务分区消息（P0-4 默认从用户会话分离），
   * 而终态回执是用户需要看到的**结论**。写入失败不影响编排（CS03）。
   *
   * S3（2026-12-11）：同时把**结构化终态**写进该消息的 `metadata.pdcaTerminal`。
   *
   * 为什么不用 `assistant/pdca_workflow` 再写一条快照：该事件会被回放成一张可见卡片
   * （`deriveConversationBlocks`）⇒ 同一会合出现"第二张任务卡"，正是本次要消除的现象。
   * 终态回执本身已落盘（`messages.jsonl`），在它上面带结构化终态即可让前端重建"已结束"，
   * 且不新增事件类型、不新增可见卡片（INV-EC-O4：用户可见状态可指向一条已落盘证据）。
   */
  protected _persistTerminalNotice(
    sessionId: string,
    taskId: string,
    text: string,
    terminal?: PdcaTerminalSnapshot
  ): void {
    try {
      this.deps.persistMessage(
        sessionId,
        this.deps.messageService.createAssistantMessage(text, {
          sessionId,
          metadata: {
            taskId,
            taskType: 'pdca-final',
            ...(terminal ? { pdcaTerminal: terminal } : {}),
          },
        })
      );
    } catch (error) {
      /* @ignore-catch — 回执写入失败不影响编排执行 */
      logger.warn('PDCA 终态回执写入失败', {
        sessionId,
        taskId,
        error: error instanceof Error ? error.message : String(error),
      });
    }
  }

  /**
   * 计划执行轮：开始文件录制，并把轮号写回会话 metadata（2026-11-28）。
   *
   * 元数据用途：`/rewind`（消息截断）按 `metadata.roundIndex[用户消息]` 取"计划开始之前"的
   * 轮号，交给 `undoRoundsSince` 级联撤消 ⇒ 计划写下的文件可随对话一起回退。
   * 拿不到会话/用户消息 ⇒ 只录制不映射（不猜）。
   *
   * 返回 `null` ⇒ 未开始录制（未接线 / 启动失败），调用方照常执行任务。
   */
  protected async _beginPlanFileRound(
    sessionId: string
  ): Promise<number | null> {
    const roundId = (await this.deps.startPlanFileRound?.(sessionId)) ?? null;
    if (roundId === null) return null;

    const session = this.deps.sessionMap.get(sessionId);
    if (!session) return roundId;
    const metadata = session.metadata as unknown as Record<string, unknown>;
    const roundIndex =
      (metadata['roundIndex'] as Record<string, number> | undefined) ?? {};
    const lastUser = [...(session.messages ?? [])]
      .reverse()
      .find((m) => m.role === 'user');
    if (lastUser?.id) {
      // 指向"计划开始之前的轮号"：截断到该用户消息时，其后（含计划轮）全部撤消
      roundIndex[lastUser.id] = roundId - 1;
      metadata['roundIndex'] = roundIndex;
    }
    metadata['roundCounter'] = roundId;
    try {
      await this.deps.persistSessionMetadata?.(session);
    } catch (error) {
      // @ignore-catch — 元数据落盘失败只影响重启后的 /rewind，不影响本轮录制
      logger.warn('计划轮号落盘失败（本次运行内仍可回退）', {
        sessionId,
        roundId,
        error: String(error),
      });
    }
    return roundId;
  }

  /** 计划执行轮：结束录制（落轮快照）。未开始 / 失败均静默（CS03-002）。 */
  protected async _endPlanFileRound(
    sessionId: string,
    messageSummary: string
  ): Promise<void> {
    try {
      await this.deps.endPlanFileRound?.(sessionId, messageSummary);
    } catch (error) {
      // @ignore-catch — 快照失败不得改变任务结论
      logger.warn('计划轮收尾失败（快照可能缺失）', {
        sessionId,
        error: String(error),
      });
    }
  }
}
