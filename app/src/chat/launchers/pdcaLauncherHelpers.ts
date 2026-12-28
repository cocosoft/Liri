// MIT License
// Copyright (c) 2026 190615273@qq.com

/**
 * PdcaLauncher 纯函数与契约类型（自 PdcaLauncher.ts 按职责拆分）。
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

const logger = getLogger('chat:pdcaLauncher');

/**
 * #28（2026-10-30）：正文是否像"被序列化的工具结果"（`{"data":…,"success":…}`）。
 *
 * 仅用于**写入侧兜底**：正常叙述文本极少以 `{` 开头且整体可 `JSON.parse`。
 * 命中即跳过回写（并 warn），避免原始 JSON 直达用户气泡。
 */
export function looksLikeSerializedJson(text: string): boolean {
  const trimmed = text.trim();
  if (!trimmed.startsWith('{') || !trimmed.endsWith('}')) return false;
  try {
    const parsed: unknown = JSON.parse(trimmed);
    return !!parsed && typeof parsed === 'object' && !Array.isArray(parsed);
  } catch {
    return false;
  }
}

/** T2-8 只读一致性观测：已告警过的会话（一次性，避免长程编排重复噪声） */
export const warnedNoParentExecution = new Set<string>();

/**
 * S3（2026-12-11）：终态回执上的**结构化终态**（持久化标记，前端据此重建"已结束"）。
 *
 * 状态词汇与检查点一致（`completed` / `failed` / `cancelled`）；`paused`（等审批）是暂停态，
 * 既非完成也非失败，前端**不得**据此判定本轮已结束。
 */
export interface PdcaTerminalSnapshot {
  status: 'completed' | 'failed' | 'cancelled' | 'paused';
  stepCount?: number;
  completedSteps?: number;
  failedSteps?: number;
}

/**
 * S3：终态快照的**唯一映射点**（导出仅供单测；调用方不得另写一份 if 链）。
 *
 * 口径与检查点一致：用户中止 ⇒ cancelled；预算耗尽 / 有未达成或阻断步骤 ⇒ failed；
 * 等审批 ⇒ paused（非终态）；其余 ⇒ completed。
 */
export function buildPdcaTerminalSnapshot(input: {
  paused?: boolean;
  aborted?: boolean;
  budgetExhausted?: boolean;
  incomplete?: boolean;
  stepCount?: number;
  completedSteps?: number;
  failedSteps?: number;
}): PdcaTerminalSnapshot {
  return {
    status: input.paused
      ? 'paused'
      : input.aborted
        ? 'cancelled'
        : input.budgetExhausted || input.incomplete
          ? 'failed'
          : 'completed',
    ...(input.stepCount !== undefined ? { stepCount: input.stepCount } : {}),
    ...(input.completedSteps !== undefined
      ? { completedSteps: input.completedSteps }
      : {}),
    ...(input.failedSteps !== undefined
      ? { failedSteps: input.failedSteps }
      : {}),
  };
}

/**
 * P1-C1（2026-12-11）：PDCA 的布尔结论 → `loopFacets` 已登记的原因码。
 *
 * 只用于**喂给判定点**（`decideTurnEnd` 的入参词汇），不落事件 ——
 * `turn/end.terminationReason` 仍只写 `awaiting_approval`（保持既有语义）。
 */
const PDCA_TURN_END_REASONS = {
  failed: 'failed',
  aborted: 'aborted',
  completed: 'completed',
} as const;

/**
 * S2（2026-12-11）：接管轮的 `turn/end` 收尾口径（唯一映射点；导出仅供单测）。
 *
 * - 等审批 ⇒ `tool_use`（审批是**调用级挂起**，不是回合失败，INV-EC-C3）；
 * - 中止 ⇒ `canceled`；阶段/计划失败或异常 ⇒ `error`；其余 ⇒ `stop`。
 *
 * P1-C1（2026-12-11）：`finishReason` 不再由本函数自建 if 链 —— 只把布尔结论翻译成
 * 已登记的原因码，判定本身交给 `turnRuntime.decideTurnEnd`（与流式 / 非流式 / 续跑
 * 同一判定点）。语义与改动前逐组等价（见 `pdcaTurnEndInfo.test.ts` 的组合表）。
 *
 * 调用方只传**布尔结论**（`paused/aborted/failed`），不在此处新写状态词字面量。
 */
export function buildPdcaTurnEndInfo(input: {
  paused?: boolean;
  aborted?: boolean;
  failed?: boolean;
  error?: string;
}): TurnEndInfo {
  // 优先级：失败 > 等审批 > 中止 > 正常（与判定点「等审批 / 中止 / 失败」的分支同源）
  const reason = input.failed
    ? PDCA_TURN_END_REASONS.failed
    : input.paused
      ? TRANSIENT_AWAITING_APPROVAL
      : input.aborted
        ? PDCA_TURN_END_REASONS.aborted
        : PDCA_TURN_END_REASONS.completed;
  return {
    finishReason: decideTurnEnd({ terminationReason: reason }),
    // 附加字段保持原样：仅「等审批且非失败」带 terminationReason，仅失败带 error
    ...(input.paused && !input.failed
      ? { terminationReason: TRANSIENT_AWAITING_APPROVAL }
      : {}),
    ...(input.failed && input.error ? { error: input.error } : {}),
  };
}

export interface PdcaLauncherDeps {
  /** 是否启用 PlanDrivenLoop */
  enablePlanDrivenLoop: boolean;
  /** TAORLoop 工厂（S1/PR9：可选轮次预算乘子 + 私有实例，扩容续跑/级联中止用） */
  taorLoopFactory: (
    sessionId: string,
    opts?: { maxTurnsMultiplier?: number; privateInstance?: boolean }
  ) => TAORLoop;
  /** 构建 TAOR 上下文 */
  buildTAORContext: (
    sessionId: string,
    toolDefinitions: any[],
    options?: any
  ) => any;
  /** 会话 map */
  sessionMap: Map<string, ChatSession>;
  /** 消息服务 */
  messageService: MessageService;
  /** 持久化消息 */
  persistMessage: (sessionId: string, message: any) => void;
  /**
   * S2（2026-12-11）：**接管轮**的回合边界（复用 `chat/services/turnRuntime`）。
   *
   * 现场：接管的模式提示 / 进度 / 终态回执都在注册回合 `turn/end` 之后裸写 ⇒ 事件流里
   * 有一串 `assistant/*` 没有 `turn/start` 承接，前端表现为"同一提问多出一条 AI 回复"。
   * 未注入 ⇒ 不写 turn（测试替身 / 无 UI 场景保持旧行为）。
   */
  turnRuntime?: {
    begin: (sessionId: string) => Promise<TurnHandle>;
    end: (
      sessionId: string,
      handle: TurnHandle,
      info: TurnEndInfo
    ) => Promise<void>;
  };
  /** 可选：任务分解 LLM Provider（PlanDrivenLoop 转正 2026-09-01；不提供则 TaskDecomposer 简单分解单子任务） */
  getDecomposerProvider?: () => Promise<AIProvider | null>;
  /** 可选：PlanDrivenLoop 工厂（P2-C 测试注入；默认内部 new PlanDrivenLoop） */
  planLoopFactory?: (config: PlanDrivenLoopConfig) => PlanDrivenLoop;
  /**
   * P2-2（2026-11-06）：会话工作区解析（与工具 cwd **同源**）。
   *
   * 用途：PDL 步骤 prompt 里告知模型"所有文件读写以此目录为准"，避免模型声称
   * "没有文件路径/工具"而空转（真机 step1 5 秒即 blocked）。可选：未注入 ⇒ 不注入该行。
   */
  getSessionWorkspacePath?: (sessionId: string) => string | undefined;
  /**
   * 2026-11-19（真机验证修复）：**步骤执行所用工具定义**（与聊天发送路径同源：
   * `toolRegistry.getToolSchemas()` → `filterToolSchemasByChatMode` → `buildToolDefinitions`）。
   *
   * 缺省（或返回空）⇒ PDL 快速路径的模型请求**不带 tools**（`ChatManagerTAORAdapter` 只在
   * `toolDefinitions.length > 0` 时下发）⇒ 模型要么自述"没有工具"（blocked）、要么把
   * `<terminal>` 之类**文本**当工具调用输出，而步骤判定会把它当完成 ⇒ **假完成**。
   */
  getToolDefinitions?: (sessionId: string) => ToolDefinition[];
  /**
   * 计划执行轮的文件回滚录制（2026-11-28）：开始/结束。
   *
   * 未注入 ⇒ 不录制（与改动前一致）。实现见 `ChatManager.startPlanFileRound` ——
   * 与聊天工具轮**隔离**的独立集成（避免并发聊天轮重置 tracker）。
   */
  startPlanFileRound?: (sessionId: string) => Promise<number | null>;
  endPlanFileRound?: (
    sessionId: string,
    messageSummary: string
  ) => Promise<void>;
  /** 把会话 metadata 落盘（计划轮号写回后调用；未注入 ⇒ 仅内存） */
  persistSessionMetadata?: (session: ChatSession) => Promise<void>;
}

/**
 * LRO-11（2026-10-26）：**执行模式提示文案**（纯函数，供单测）。
 *
 * 真机实证：用户无法从界面判断"编排接管了没有、是不是只跑了单步"，于是把 900+ 次
 * 工具调用的普通循环误认为"长任务已被编排"。此文案在**真正执行前**落一条会话消息。
 */
export function formatPdcaModeHint(
  mode: 'simple' | 'decomposed' | 'direct'
): string {
  if (mode === 'simple') {
    return (
      '🧭 已用编排接管：本次为**单步快速路径**（未分步）。\n' +
      '若需要严格分步与逐步验收，可用 `/goal start <描述>` 走经典阶段链。'
    );
  }
  if (mode === 'decomposed') {
    return '🧭 已用编排接管：本次**分步执行**（每步独立验收）。';
  }
  return '🧭 已用编排接管：本次**直执行**（任务分解未成功，降级为单步）。';
}

/**
 * P0-5（2026-11-06）：任务**终态回执**文案（纯函数，供单测）。
 *
 * 为什么需要：P0-4 把任务步骤消息默认从用户会话中分离（`isTaskMessage`），
 * 于是「任务完成 / 未达成 / 中止 / 等审批」也一并被隐藏 —— 用户只看到任务悄无声息地结束
 * （即 P0-5 的原始症状）。终态回执是**一条结论**，不是步骤消息 ⇒ 不设 `isTaskMessage`，
 * 保留在用户会话；步骤细节仍在编排面板与 `?includeTask=1` 审计视图里。
 */
export function formatPdcaTerminalNotice(input: {
  /** 终态档位（`awaitingApproval=true` 时不使用） */
  outcome?: 'completed' | 'partial' | 'aborted' | 'budget' | 'failed';
  /**
   * `true` = 任务停在「等待阶段审批」。
   *
   * 用布尔而非状态词汇（如 `awaiting_approval`）：本参数只是**回执呈现档位**，不是状态机状态；
   * 写成状态词汇会被 `lint:state-ratchet` 当成新的状态字面量出现点（需登记）。
   */
  awaitingApproval?: boolean;
  /**
   * 暂停来源（仅 `awaitingApproval=true` 时使用）：
   * - `stage`（缺省）= 阶段链在等**阶段审批**；
   * - `tool` = PDL 快路径的工具调用在等**用户批准**（审批卡片）。
   *
   * 为什么必须区分：两者恢复方式不同（编排面板 / 审批卡片），统一写成"等待阶段审批"
   * 会让用户在编排面板里找一个不存在的确认入口（会话 `session_mwdcivrue74d4838ff`）。
   */
  approvalSource?: 'stage' | 'tool';
  completed: number;
  total: number;
  /** partial 时的未达成数 */
  failed?: number;
  /**
   * 2026-12-11：完成步中**未提供结论标记**（`step_unverified`）的条数。
   *
   * 与 `failed` 分开：未证实 ≠ 明确失败（不把历史计划打红），但也不得播报 ✅ 完成。
   */
  unverified?: number;
  /** 依赖阻断未执行数 */
  blocked?: number;
  /** failed 时的原因（调用方已截断） */
  error?: string;
  /** 计量单位（步 / 阶段） */
  unit?: string;
  /**
   * P0（2026-11-24，真机 `session_mwq5ookl21aa28ea96`）：任务 ID。
   *
   * 阶段审批**没有收件箱卡**，只写「请在编排面板确认后继续」会让用户找不到可点入口
   * （真机即因此一直没人批准，直到重启被判孤儿收口）。带上 ID ⇒ 顺带给出
   * `/goal approve stage <taskId>` 这条确定可用的命令。
   */
  taskId?: string;
  /**
   * 2026-12-06：完成情况要点（`buildCompletionSummary` 的产物）。
   *
   * 用户反馈「执行完任务后只有 X/Y 步完成，没有总结」—— 终态回执只报计数，
   * 各步骤真实产出从未被消费。传入即追加在结论行之后；为空/缺省 ⇒ 保持原回执。
   */
  details?: string;
}): string {
  const unit = input.unit ?? '步';
  const progress = `${input.completed}/${input.total} ${unit}完成`;
  const extra: string[] = [];
  if ((input.failed ?? 0) > 0 && input.outcome !== 'failed') {
    extra.push(`${input.failed} ${unit}未达成`);
  }
  // 2026-12-11：未提供结论标记 ⇒ 未证实达成（既不是成功也不是失败，必须显式出现）
  if ((input.unverified ?? 0) > 0) {
    extra.push(`${input.unverified} ${unit}未证实达成（未提供结论标记）`);
  }
  if ((input.blocked ?? 0) > 0) {
    extra.push(`${input.blocked} ${unit}因依赖阻断未执行`);
  }
  const suffix = extra.length > 0 ? `（${extra.join('，')}）` : '';
  let notice: string;
  if (input.awaitingApproval) {
    notice =
      input.approvalSource === 'tool'
        ? `⏸ 编排任务暂停：等待**工具审批**（${progress}${suffix}）。请在审批卡片（或收件箱）处理后继续；批准后会自动续跑，剩余步骤不会被执行。`
        : `⏸ 编排任务暂停：等待阶段审批（${progress}${suffix}）。请在编排面板确认后继续${
            input.taskId ? `，或执行 /goal approve stage ${input.taskId}` : ''
          }。`;
  } else {
    switch (input.outcome ?? 'completed') {
      case 'completed':
        notice = `✅ 编排任务完成：${progress}${suffix}。步骤详情见编排面板。`;
        break;
      case 'partial':
        notice = `⚠️ 编排任务未完全达成：${progress}${suffix}。步骤详情见编排面板。`;
        break;
      case 'aborted':
        notice = `⏹ 编排任务已中止：${progress}${suffix}。重新发送需求可继续。`;
        break;
      case 'budget':
        notice = `⚠️ 编排任务因预算耗尽结束：${progress}${suffix}。步骤详情见编排面板。`;
        break;
      case 'failed':
        notice = `❌ 编排任务执行失败${input.error ? `：${input.error}` : ''}。可重新发送需求重试。`;
        break;
      default:
        notice = `⚠️ 编排任务结束：${progress}${suffix}。`;
    }
  }
  const details = input.details?.trim();
  return details ? `${notice}\n\n${details}` : notice;
}

/**
 * P2-3（2026-11-28）：计划**终态**投影成的 `terminationReason`（供
 * `resolveSessionStateAfterMessage` 决定会话状态：`completed` ⇒ active、`error` ⇒ error）。
 *
 * 未终态 ⇒ `undefined`（中间进度不得改动会话状态）。
 * 纯函数，便于单测（`app/tests/tasks/pdcaTerminalStatus.test.ts`）。
 */
export function planTerminalReason(input: {
  isDone: boolean;
  failed: number;
}): 'error' | 'completed' | undefined {
  if (!input.isDone) return undefined;
  return input.failed > 0 ? 'error' : 'completed';
}

/**
 * P1-1 补线（2026-12-04）：PDL 快速路径的循环台账终态。
 *
 * 此前只写 checkpoint、不写 `loop_runs` ⇒ §7-4「L1–L12 全写台账」对 L3 不成立。
 * 与 LRO 的 `recordPdcaLifecycle` 同口径（fail-open，不阻断用户回执）。
 */
export function recordPlanLoopRun(input: {
  taskId: string;
  sessionId: string;
  startedAt: number;
  stopReason: LoopStopReason;
  metadata?: Record<string, unknown>;
}): void {
  void getLoopRunStore().record({
    loopType: 'pdca',
    loopKey: input.taskId,
    sessionId: input.sessionId,
    stopReason: input.stopReason,
    triggerKind: 'pdca',
    startedAt: input.startedAt,
    endedAt: Date.now(),
    ...(input.metadata ? { metadata: input.metadata } : {}),
  });
}

/** PDL 终态 → 停止原因（暂停/中止/预算/未达成/完成，顺序与 checkpoint 补丁一致） */
export function mapPlanLoopStopReason(input: {
  paused: boolean;
  aborted: boolean;
  budgetExhausted: boolean;
  incomplete: boolean;
}): LoopStopReason {
  if (input.paused) return 'loop_blocked';
  if (input.aborted) return 'loop_aborted';
  if (input.budgetExhausted) return 'loop_budget_exhausted';
  if (input.incomplete) return 'loop_error';
  return 'loop_completed';
}

/**
 * PDL 终态的 checkpoint 补丁（自 `launch()` 原样外移，P3-2，2026-11-17）。
 *
 * 相位 / 状态 / 三个时间戳的映射判定顺序与内联版一致：
 * 暂停（等审批）⇒ running + stage_awaiting_approval；中止 ⇒ abort；预算耗尽或有
 * 未达成/未执行步骤 ⇒ failed；否则 completed。
 */
export function buildPlanLoopTerminalPatch(input: {
  paused: boolean;
  aborted: boolean;
  budgetExhausted: boolean;
  incomplete: boolean;
}): {
  phase: 'stage_awaiting_approval' | 'execute';
  status: 'running' | 'abort' | 'failed' | 'completed';
  completedAt: string | undefined;
  abortedAt: string | undefined;
  failedAt: string | undefined;
} {
  const { paused, aborted, budgetExhausted, incomplete } = input;
  return {
    // 相位复用 LRO 的待审批相位 ⇒ 留存策略与 UI 都能识别"在等用户"
    phase: paused ? 'stage_awaiting_approval' : 'execute',
    status: paused
      ? 'running'
      : aborted
        ? 'abort'
        : budgetExhausted || incomplete
          ? 'failed'
          : 'completed',
    completedAt:
      paused || aborted || budgetExhausted || incomplete
        ? undefined
        : new Date().toISOString(),
    abortedAt: aborted ? new Date().toISOString() : undefined,
    failedAt:
      !paused && (budgetExhausted || (!aborted && incomplete))
        ? new Date().toISOString()
        : undefined,
  };
}

/**
 * PDL 终态回执文案（自 `launch()` 原样外移，P3-2，2026-11-17）。
 * 暂停 ⇒ 等工具审批；否则按 aborted / budget / partial / completed 分流。
 */
export function buildPlanLoopTerminalNotice(input: {
  paused: boolean;
  aborted: boolean;
  budgetExhausted: boolean;
  result: PlanDrivenLoopResult;
}): string {
  const { paused, aborted, budgetExhausted, result } = input;
  // 2026-12-06：把各步骤真实产出压成「完成情况」要点（此前只报 X/Y 步完成）。
  // 直接执行（未分解）的正文已在对话流中，不重复追加。
  // 2026-12-11：未提供结论标记的步骤（未证实达成）—— 与"成功/失败/暂停"分开呈现，
  // 且阻断终态判为"未完全达成"（否则回执 ✅ 完成 与 PDL 汇总/进度播报自相矛盾）。
  const unverified = result.unverifiedSteps ?? 0;
  const stepItems = result.stepResults.map((step) => ({
    label: step.description,
    status: step.paused
      ? ('waiting' as const)
      : step.unverified === true
        ? ('unverified' as const)
        : step.state === 'completed'
          ? ('success' as const)
          : step.state === 'failed'
            ? ('failure' as const)
            : ('omitted' as const),
    detail: summarizeTaskOutput(
      step.state === 'completed' ? step.output : (step.error ?? step.output)
    ),
  }));
  const blockedItems = result.blockedSteps.map((blocked) => ({
    label: blocked.description,
    status: 'omitted' as const,
    detail: summarizeTaskOutput(blocked.reason),
  }));
  const details =
    result.decomposed && stepItems.length + blockedItems.length > 0
      ? buildCompletionSummary([...stepItems, ...blockedItems])
      : '';
  const base = paused
    ? {
        awaitingApproval: true as const,
        approvalSource: 'tool' as const,
        completed: result.completedSteps,
        total: result.stepCount,
        blocked: result.blockedSteps.length,
      }
    : {
        outcome: aborted
          ? ('aborted' as const)
          : budgetExhausted
            ? ('budget' as const)
            : result.failedSteps > 0 || unverified > 0
              ? ('partial' as const)
              : ('completed' as const),
        completed: result.completedSteps,
        total: result.stepCount,
        failed: result.failedSteps,
        ...(unverified > 0 ? { unverified } : {}),
        blocked: result.blockedSteps.length,
      };
  return formatPdcaTerminalNotice(details ? { ...base, details } : base);
}

