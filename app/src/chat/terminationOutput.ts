// MIT License
// Copyright (c) 2026 190615273@qq.com

/**
 * terminationOutput —— 终止原因 → 收尾文案 / 目标原因码（ReActToolLoop 拆分批 U-22/S1）
 *
 * **来源**：从 `ReActToolLoop.ts` 外移 `resolveTerminationOutput`（208 行）与
 * `mapTerminationToGoalReason`（57 行），以及 `EMPTY_OUTPUT_FALLBACK_TEXT` 常量。
 *
 * **职责（单一：给定终止事实，产出收尾文案与目标层原因码）**：
 *   ① `resolveTerminationOutput`：`switch (reason)` **穷尽映射**（`default` 用 `never` 断言
 *      ⇒ 新增 `TerminationReason` 成员而不补文案会编译失败），并在"无提示 + 无可见正文"时兜底；
 *   ② `mapTerminationToGoalReason`：语义等价才共用原因码（`loop_detected` ⇒ 真·无进展）。
 *
 * **行为等价**：全部文案、日志字段、`concurrentReasons` 并列上报与判定顺序**逐字未变**。
 */

import { getLogger } from '@openliri/infra/monitoring';
import type { TerminationReason } from '@modules/query';
import type { GoalTurnReason } from '@modules/tasks';
// P1-C4（2026-12-11）：原因 → (会话状态, turn/end 词) 的唯一表，语义取 `loopFacets`（与
// `loop_runs` 台账同表）；`turnRuntime.decideTurnEnd` 与两处会话状态收敛都只读本表。
import {
  facetForTerminationReason,
  LOOP_OUTCOME_ABORTED,
  LOOP_OUTCOME_FAILED,
  LOOP_OUTCOME_SUCCESS,
  type LoopFacet,
} from '@openliri/infra/system/loopFacets';
// 2026-11-12：审批等待提示文案上移到 `@shared/types`（前端渲染期剥离，唯一来源）
import { AWAITING_APPROVAL_NOTICE } from '@shared/types';
// BUG-E 第二轮复验（2026-10-27）：可见性判定需先剥离 `<think>`（与终稿校验同源，CS01）
import { stripThinkResponseTags } from './services/context/thinkTags.js';
// 2026-12-10：强制收敛的收尾文案外移（控制本文件行数，R04 健康度阈值）
import {
  buildForcedConvergeNotice,
  describeConvergeReason,
} from './forcedConvergeNotice.js';
import { budgetExhaustedSuffix, timeoutSuffix } from './terminationSuffixes.js';
// `awaiting_approval` 的唯一事实源（状态词汇棘轮：禁止裸字面量）
import { TRANSIENT_AWAITING_APPROVAL } from './services/ToolExecutionService.js';
// P1-C4：处置档位复用会话状态的规范枚举（状态词汇棘轮：禁止裸字面量）
import { DataSessionStatus } from '@modules/session/types/session.js';

const logger = getLogger('chat:reactToolLoop');

/**
 * 一期 F1-1（2026-09-23）："正常结束但零文本"的兜底文案（原文案受逐字回归守卫）
 *
 * N-11（2026-11-06 真机长程任务）：补一句**可继续**的指引 —— 实测长程任务里空回复前
 * 往往已经写出部分文件（`output/mario-verify/index.html` 等），旧文案只说"请重发消息"，
 * 用户不知道产物还在、也不知道能原地续跑。
 */
export const EMPTY_OUTPUT_FALLBACK_TEXT =
  '\n\n⚠️ 本次未能生成回复（模型本轮未产出可见内容，可能因输出被截断或空回复重试已达上限）。' +
  '若本轮已有产物写入工作区，直接回复「继续」即可接着执行剩余步骤；否则请重发消息或换个问法重试。';

/**
 * 2026-11-06（审批根因簇 P0-2）：等待审批的收尾提示 —— **单一文案来源**。
 *
 * 流式路径由 `resolveTerminationOutput('awaiting_approval')` 拼进助手消息；
 * 非流式（TAOR）路径没有 finalize 消息，由 `ChatOrchestrator` 用它补一条助手消息
 * ⇒ 两条路径的用户可见文案逐字一致，不出现第二份硬编码。
 *
 * 2026-11-12：文案已上移到 `@shared/types`（前端渲染期按结构化字段把它从正文剥掉，
 * 改由审批卡片提示「批准后自动继续」）—— 此处仅**再导出**，保持既有调用点不变。
 */
export { AWAITING_APPROVAL_NOTICE };

/**
 * 「等待审批」的 `finishReason` 取值 —— **唯一命名来源**。
 *
 * P3-2/T1（2026-11-16）：判据与落盘都要用它，禁止在新代码里再写字面量
 *（state 字面量棘轮 Register-or-Fail；两条路径的判据必须同源，见
 * `orchestrator/awaitingApprovalNotice.ts` 头注）。
 *
 * 2026-11-24：常量与「清理陈旧审批标记」的实现已上移到 `@shared/types`
 *（服务端读消息也要用，packages 不能反向依赖 app）—— 此处**再导出**，调用点不变。
 */
export {
  AWAITING_APPROVAL_FINISH_REASON,
  clearAwaitingApprovalTurnMarkers,
} from '@shared/types';
export type { ApprovalTurnMarkerMessage } from '@shared/types';

/** 收尾提示去重所需的最小消息形状 */
export interface TerminationNoticeMessage {
  id?: string;
  role?: string;
  content?: unknown;
}

/**
 * 2026-11-11：连续「等待审批」时收尾提示只保留一次（去重）。
 *
 * 真机 `session_mwbpcffhbe33e6fcdc`：同一轮里每暂停一次就追加一遍
 * 「⏸ 有工具调用正在等待你的审批…」，单轮写了 7 条完全相同的 assistant 气泡。
 * 判据：从会话末尾往前扫，跳过本轮正在收尾的消息；先遇到 `user` ⇒ 新提问，提示照常写；
 * 先遇到 `assistant` ⇒ 看它正文是否已以同一提示结尾。仅"连续暂停且中间没有新提问"才抑制
 * （审批卡片仍逐张出现，`metadata.finishReason` 照常落盘）。
 */
export function suppressDuplicateApprovalNotice<
  T extends { suffix: string; finishReason?: string },
>(
  output: T,
  messages: ReadonlyArray<TerminationNoticeMessage> | undefined,
  currentId?: string
): T {
  if (output.finishReason !== 'awaiting_approval') return output;
  if (!hasTrailingApprovalNotice(messages, currentId)) return output;
  return { ...output, suffix: '' };
}

function hasTrailingApprovalNotice(
  messages: ReadonlyArray<TerminationNoticeMessage> | undefined,
  currentId?: string
): boolean {
  if (!messages) return false;
  for (let i = messages.length - 1; i >= 0; i--) {
    const message = messages[i];
    if (message.id === currentId) continue;
    if (message.role === 'user') return false;
    if (message.role !== 'assistant') continue;
    const content = typeof message.content === 'string' ? message.content : '';
    return content.trimEnd().endsWith(AWAITING_APPROVAL_NOTICE);
  }
  return false;
}

/**
 * 2026-11-09：中止类收尾文案 —— **单一文案来源**（CS01）。
 *
 * 流式路径经 `resolveTerminationOutput` 的 `system_aborted` / `aborted` 分支拼进助手消息；
 * 非流式（TAOR）路径取消后无可见正文时，由 `ChatOrchestrator` 用同源常量补一条助手消息
 * ⇒ 两条路径逐字一致，不出现第二份硬编码；也不会被误落 BUG-E「本次未能生成回复」兜底。
 */
export const SYSTEM_ABORTED_SUFFIX =
  '\n\n⏹ 本轮生成已中止（连接中断或会话被关闭）。如需继续，请重新发送消息。';

/** 用户主动停止（见 `SYSTEM_ABORTED_SUFFIX` 头注：同一唯一来源） */
export const USER_ABORTED_SUFFIX = '\n\n⏹ 已按你的请求停止本轮生成。';

/**
 * Q5（2026-11-30，真机 `session_mx1oo7p87e3cdfc741`）：收尾时是否**已有更新一轮的用户输入**。
 *
 * 现象：用户点「停止」与新消息（「请继续」）几乎同刻到达 ⇒ 旧轮把
 * 「⏹ 已按你的请求停止本轮生成」写回**旧** assistant 消息；前端按到达顺序渲染后，
 * 看起来像"新消息之后才提示上一轮已停止"，且旧轮把新输入当成了自己的收尾背景。
 *
 * 判据（纯函数、无文案比对，CS02）：以本轮 assistant 消息在 `session.messages` 中的位置为界，
 * 其后若已出现 `user` 消息 ⇒ 用户已发起新一轮，旧轮的停止提示不再有意义（抑制）。
 * 找不到 assistant 消息（尚未落盘）⇒ 一律不抑制（保守，保持既有行为）。
 */
export function shouldSuppressUserAbortNotice(params: {
  terminationReason: string;
  messages?: ReadonlyArray<{ id: string; role: string }>;
  assistantMessageId?: string;
}): boolean {
  if (params.terminationReason !== 'aborted') return false;
  const messages = params.messages;
  if (!messages || messages.length === 0) return false;
  const id = params.assistantMessageId;
  const index = id ? messages.findIndex((m) => m.id === id) : -1;
  if (index < 0) return false;
  for (let i = messages.length - 1; i > index; i -= 1) {
    if (messages[i]?.role === 'user') return true;
  }
  return false;
}

/**
 * N-3（2026-11-06 真机）：本轮**失败**收尾 ⇒ 会话状态落 `error`（列表显示"本轮出错"）。
 *
 * 与下方 `resolveTerminationOutput` 的 `switch (reason)` 同源：失败族的收尾原因集中在这里，
 * 供 `ChatMessagePersistence` 的会话状态收敛判定消费（此前只有 `awaiting_approval` 会写状态，
 * `circuit_breaker` / `empty_output` 等失败收尾一律留在 `active`）。
 *
 * ⚠️ 新增失败类收尾原因时**两处同改**：`switch` 文案 + 本集合。
 */
export const FAILED_TURN_REASONS: ReadonlySet<string> = new Set([
  'error',
  'internal_error',
  'reasoning_error',
  'circuit_breaker',
  'loop_detected',
]);

/**
 * 2026-12-11：**强制收敛**这一类收尾（主动停下 + 已交付总结 + 可回复「继续」）。
 *
 * 单一事实源：会话状态落 `paused`（`PAUSED_TURN_REASONS` 引用本集合）、
 * `turn/end.finishReason` 落 `stop`（回合确实结束了、也交付了总结）而**不是** `error`。
 * 判定依据只有原因码，不做文案匹配（CS02）。
 */
export const CONVERGED_TURN_REASONS: ReadonlySet<string> = new Set([
  'exploration_fatigue',
  'explore_budget_exhausted',
  // 重读同一资源触发的收敛同档（可续、非故障）
  'read_reexplore',
]);

/**
 * N-3：本轮**可续**收尾（额度/轮次/空输出/连接中断）⇒ 会话状态落 `paused`
 * （列表显示"已暂停/可恢复"警告，不伪装成故障）。
 *
 * `empty_output` / `output_budget_exhausted` 都属"直接回复「继续」即可"的形态；
 * `timeout` / `compaction_failed` 只在 `metadata.terminationReason` 出现；
 * `no_progress`（无进展熔断）同属可续 —— 详见集合内注释（2026-11-25 语义订正）。
 */
export const PAUSED_TURN_REASONS: ReadonlySet<string> = new Set([
  'empty_output',
  'output_budget_exhausted',
  'max_turns',
  'budget_exhausted',
  'timeout',
  'compaction_failed',
  'system_aborted',
  // 2026-12-11（P1-C4，用户裁定）：**环境阻塞不是失败** —— 与 `loopFacets`
  //（`environment_blocked` = paused + needsHuman）及 INV-EC-A5「环境阻塞不以整轮失败收口」
  // 对齐。此前它在失败族 ⇒ 侧栏显示「本轮出错」，而同一轮 `turn/end` 记的是 `stop`。
  'environment_blocked',
  // 2026-11-25（真机 `session_mwrf18pu00456e0f2b` 复盘）：**无进展熔断不是故障**。
  // `no_progress` 是"连续 N 轮同签名工具调用、主动停下防空转"，会话完全可续
  //（收尾文案本身就在给"指个文件 / 换个说法 / 回复继续"的出路）⇒ 落 `error` 会让侧栏
  // 显示"本轮出错"，与"我把它叫停了"的真实语义相反。改落 `paused`（可续中断）。
  'no_progress',
  // 2026-12-11（会话 `session_mxhtsz9ea02caf5fca`）：强制收敛同属"可续、非故障"
  //（取值见 `CONVERGED_TURN_REASONS`，与 `turn/end.finishReason` 共用同一集合）。
  ...CONVERGED_TURN_REASONS,
  // 注：`yielded`（让出等待子代理）**不进任何集合** —— 会话对外状态保持 running，
  // 既不标 paused/error，也不按 success 清标记（恢复通路由 YieldRegistry 承担）。
]);

/**
 * 2026-11-13：**正常跑完**的收尾原因 ⇒ 若会话此前停在可重开态（待审批/暂停/出错），
 * 应收敛回 `active`。
 *
 * 场景：审批通过后的续跑（`resumeStream`）没有新的 user 消息，末条 assistant 正常收尾；
 * 若只靠"用户重新发言才重开"，`requires_action` 会永久挂在列表上（审批早已处理完）。
 */
export const SUCCESS_TURN_REASONS: ReadonlySet<string> = new Set([
  'stop',
  'completed',
  'tool_calls',
  'tool_use',
  // RC-3 / D10（2026-12-07）：回合正常收口，只是任务清单仍有未完成项
  //（会话可继续对话 ⇒ 启动对账按"已闭合"处理，不标 paused/error）。
  'todo_unfinished',
]);

/** `turn/end.finishReason` 的四值（与 `turnRuntime.TURN_FINISH_REASONS` 同值；不互相 import 以免成环） */
export type TurnDispositionFinishReason =
  | 'stop'
  | 'tool_use'
  | 'error'
  | 'canceled';

/**
 * 会话语义档（复用规范枚举；调用方各自映射到 `DataSessionStatus` / `SessionStatus`）；
 * `null` = **不改标记**（用户主动停止 / 未知原因）。
 */
export type TurnDispositionSessionStatus =
  | DataSessionStatus.ACTIVE
  | DataSessionStatus.REQUIRES_ACTION
  | DataSessionStatus.ERROR
  | DataSessionStatus.PAUSED
  | null;

export interface TurnDisposition {
  /** 本轮 `turn/end.finishReason` */
  finishReason: TurnDispositionFinishReason;
  /** 会话状态应收敛到的档 */
  sessionStatus: TurnDispositionSessionStatus;
}

/**
 * P1-C4（2026-12-11，用户裁定）：**原因 → 处置的唯一表**（纯函数）。
 *
 * 为什么需要：此前「会话状态收敛」（`messagePersistence` / `sessionStatusReconcile` 的
 * 四条集合谓词）与「`turn/end.finishReason`」（`turnRuntime.decideTurnEnd` 的分支链）是
 * 两套独立判断，同一条原因可以一边判 `paused`、一边判 `error`
 *（`environment_blocked` 即实例）。现在两处都只读本表派生，禁止再各写一份。
 *
 * 口径（用户裁定）：
 * 1. `turn/end` 词取 `loopFacets` 的结果语义 —— 中止 ⇒ `canceled`、失败 ⇒ `error`，
 *    其余（成功 / 未完成 / 等待型暂停）⇒ `stop`；等审批例外 ⇒ `tool_use`（调用级挂起）。
 *    **凡 facet `resumable` 的未完成原因一律 `stop`**（不以 `error` 表达可续收尾）。
 * 2. 会话状态按"是否需要人 / 是否可续"分档（四个集合的成员即登记表，本函数是唯一出口）。
 *
 * @returns 未知原因也返回（facet 会落 `unclassified` ⇒ `error`，不改会话标记）；
 *          `reason` 为空 ⇒ `null`（没有可判定的收尾原因）。
 */
export function resolveTurnDisposition(
  reason: string | undefined,
  facts?: { hasFinalToolCalls?: boolean }
): TurnDisposition | null {
  if (!reason) return null;
  return {
    finishReason: resolveDispositionFinishReason(
      reason,
      facetForTerminationReason(reason),
      facts?.hasFinalToolCalls === true
    ),
    sessionStatus: resolveDispositionSessionStatus(reason),
  };
}

function resolveDispositionFinishReason(
  reason: string,
  facet: LoopFacet,
  hasFinalToolCalls: boolean
): TurnDispositionFinishReason {
  // 等审批是**调用级挂起**（INV-EC-C3），不是本轮失败
  if (reason === TRANSIENT_AWAITING_APPROVAL) return 'tool_use';
  if (facet.outcome === LOOP_OUTCOME_ABORTED) return 'canceled';
  if (facet.outcome === LOOP_OUTCOME_FAILED) return 'error';
  // 正常完成但 provider 末次响应仍带 tool_calls ⇒ 回合本应继续（与"无原因"兜底同口径）；
  // 未完成 / 等待型暂停一律 `stop`（本轮已主动收尾且有可见提示）。
  if (hasFinalToolCalls && facet.outcome === LOOP_OUTCOME_SUCCESS) {
    return 'tool_use';
  }
  return 'stop';
}

function resolveDispositionSessionStatus(
  reason: string
): TurnDispositionSessionStatus {
  if (reason === TRANSIENT_AWAITING_APPROVAL) {
    return DataSessionStatus.REQUIRES_ACTION;
  }
  if (FAILED_TURN_REASONS.has(reason)) return DataSessionStatus.ERROR;
  if (PAUSED_TURN_REASONS.has(reason)) return DataSessionStatus.PAUSED;
  if (SUCCESS_TURN_REASONS.has(reason)) return DataSessionStatus.ACTIVE;
  // 用户主动停止（`aborted`）与未知原因：不做标记，保持原状
  return null;
}

export interface TerminationOutputInput {
  /** 终止原因（唯一来源：`getTerminationReason()`） */
  reason: TerminationReason;
  /** 当前迭代轮次 */
  iteration: number;
  /** 轮次上限 */
  maxIterations: number;
  /** 达上限收尾总结（无总结 ⇒ 默认提示） */
  maxIterationsSummary?: string;
  /** 长任务信号（触顶时给出编排建议） */
  isLongTaskSignal: boolean;
  /**
   * P2（2026-12-06）：工具轮次预算读数 —— 接近上限时给**用户可见**提示。
   *
   * 此前预算只活在日志/steering（模型可见），用户不知道还剩多少轮；
   * 缺省 ⇒ 不追加（保持既有测试桩/调用点零行为变更）。
   */
  toolBudget?: { consumedTurns: number; maxTurns: number; toolCalls: number };
  /** 循环检测事实（与 `max_turns` 并列上报） */
  loopDetected?: { detector: string; message: string } | null;
  /** 预算耗尽事实（`loop` = 窗口预算；`daily` = 日限额，可能已挂起可续跑） */
  lastBudgetExhausted?: { kind: 'loop' | 'daily'; suspended: boolean };
  /** 错误类终止的透传正文 */
  lastError?: string;
  /**
   * 2026-12-10（真机 `session_mxhlesj1a944eadb81`）：本次是**强制收敛**（如
   * `exploration_fatigue`）而非真·轮次耗尽——收尾文案必须据此分家：
   * 不再显示"已达到最大工具轮次限制 (N)"（N 是被改写后的假上限），也不再推送
   * `/goal start` 编排建议。缺省 ⇒ 保持既有"轮次上限"文案。
   */
  forcedConvergeReason?: string;
  /**
   * 复查项 F（2026-12-11）：同轮被"先到先得"压制、但确实命中的其它**收敛**原因
   * ⇒ 并列进 `concurrentReasons`（metadata），不再只留在日志里（否则复盘看不到第二个守卫）。
   */
  supersededConvergeReasons?: readonly string[];
  /** 会话总时长上限终止时被丢弃的工具调用数 */
  droppedToolCallsAtStop: number;
  /** 会话总时长上限（毫秒） */
  maxTotalDurationMs: number;
  /** 最终助手消息内容（用于"无可见正文"兜底判定） */
  assistantMessageContent?: string | Array<{ type: string; value?: unknown }>;
  /**
   * Q5（2026-11-30）：会话消息快照 + 本轮 assistant 消息 id —— 判定"用户是否已发新消息"，
   * 用于中止收尾时抑制旧轮的「已停止」提示。缺省 ⇒ 一律不抑制（保持既有行为）。
   */
  messages?: ReadonlyArray<{ id: string; role: string }>;
  assistantMessageId?: string;
}

export interface TerminationOutput {
  suffix: string;
  finishReason?: string;
  reason: TerminationReason;
  /**
   * 一期 O1-1（2026-09-24）：与主原因**同时命中**的其它终止原因（并列上报）。
   *
   * 唯一来源：判别器把 `max_turns` 排在 `loop_detected` **之前** ⇒ 长任务"既循环又到
   * 轮次上限"时，循环信号此前只出现在**文案/日志**里，`metadata.finishReason` 仍是
   * `max_turns` ⇒ 按 metadata 消费的下游（统计/前端归因/审计）看不到循环（问题清单 G2）。
   * 本字段**不改判别器优先级语义**，只把已被识别的事实结构化（与 F2-5 文案并列同源）。
   */
  concurrentReasons?: TerminationReason[];
  /**
   * BUG-A（2026-10-27，真机长程任务）：本轮**无可见正文**、已落 `EMPTY_OUTPUT_FALLBACK_TEXT`
   * 兜底文案的结构化标记。
   *
   * **为什么结构化**：兜底文案随最终消息落盘后，下游（PDCA 自动升级）曾把这段文案当作
   * **任务描述**传给编排器（实测 `descPreview` = 兜底文案，进而建出与任务无关的 PDCA 需求）。
   * 判定"是否兜底"必须依赖本标记，**禁止对文案做字符串匹配**（CS02）。
   */
  emptyOutputFallback: boolean;
}

/**
 * BUG-A（2026-10-27）：判定一条已落盘的助手消息是否为"空输出兜底"投影。
 *
 * 唯一事实来源是消息 `metadata.emptyOutputFallback`（由 `computeFinalMessage` 写入），
 * **禁止**比对正文文案（CS02）。
 */
export function isEmptyOutputFallbackMessage(message: unknown): boolean {
  const meta = (message as { metadata?: Record<string, unknown> } | null)
    ?.metadata;
  return meta?.['emptyOutputFallback'] === true;
}

/**
 * N-13（2026-11-06）：判定一条助手消息是否为「输出预算被推理耗尽」的收尾。
 *
 * 与 `isEmptyOutputFallbackMessage` 同构（只读结构化 `metadata.finishReason`，禁止比对文案）：
 * 这类轮次同样**没有模型产出**，不应作为 PDCA 编排的任务描述来源。
 */
export function isOutputBudgetExhaustedMessage(message: unknown): boolean {
  const meta = (message as { metadata?: Record<string, unknown> } | null)
    ?.metadata;
  return meta?.['finishReason'] === 'output_budget_exhausted';
}

/**
 * BUG-E（2026-10-27 真机长程任务）：判定助手消息内容里是否存在**用户可见正文**。
 *
 * 口径（与 `ContentBlockType` 一致）：`text` / `code` 且 `value` 非空白才算可见；
 * `thinking` / `tool_call` / `tool_result` **都不算**（模型"只想了没答"就是这个形态）。
 *
 * 为什么不能 `Array.isArray ⇒ true`：长程任务收尾时 `content` 常是空数组或只含工具块，
 * 旧判定直接跳过兜底 ⇒ 落库 `fullContentLength=0`，用户看到一片空白。
 */
export function hasVisibleAssistantText(
  rawContent: string | Array<{ type: string; value?: unknown }> | undefined
): boolean {
  // BUG-E 第二轮复验（2026-10-27 14:01Z）：**只含 `<think>` 的正文不算可见** ——
  // 实测末条 assistant 为 `<think>上次调用漏了参数…</think>`，旧判据 trim 后非空 ⇒
  // 跳过兜底 ⇒ HTTP `contentLength` 远小于用户实际可见（剥掉 think 后为空）。
  // 复用既有剥离器（CS01，不重复造）。
  if (typeof rawContent === 'string') {
    return stripThinkResponseTags(rawContent).trim().length > 0;
  }
  if (!Array.isArray(rawContent)) return false;
  return rawContent.some((block) => {
    if (typeof block?.value !== 'string') return false;
    // 代码块保留原样（正文里可能合法包含 `<think>` 字样）
    if (block.type === 'code') return block.value.trim().length > 0;
    if (block.type !== 'text') return false;
    return stripThinkResponseTags(block.value).trim().length > 0;
  });
}

/**
 * BUG-E 补口（2026-10-27 真机复验）：**非 ReActToolLoop 路径**（TAOR/批处理）的空答复兜底。
 *
 * 背景：`TAORLoop.finalize()` 只返回统计、不产出消息，上层取"会话最后一条 assistant"作
 * 返回值；末轮无可见文本时该值为空 ⇒ HTTP 200 且 `contentLength=0`（实测
 * `stopReason=diminishing_returns`，13:57:17Z），用户拿不到任何答复。
 *
 * 与 `resolveTerminationOutput` 的统一兜底**同源**（同一常量、同一 `hasVisibleAssistantText`
 * 判据、同一 `metadata.emptyOutputFallback` 标记），只是不依赖 ReAct 的 `TerminationReason`。
 *
 * @returns `null` ⇒ 已有可见正文，**不得**追加任何文案
 */
export function buildEmptyReplyFallback(
  assistantContent:
    | string
    | Array<{ type: string; value?: unknown }>
    | undefined
): { content: string; metadata: Record<string, unknown> } | null {
  if (hasVisibleAssistantText(assistantContent)) return null;
  // T-⑥08 同源诊断：该兜底触发时必须留痕，否则"高频空回复"无法归因
  const blocks = Array.isArray(assistantContent) ? assistantContent : [];
  const blockTypes = Array.from(new Set(blocks.map((b) => b.type)));
  logger.warn(
    'chat:emptyReplyFallback（非 ReAct 路径本轮无可见回复，已补兜底文案）',
    {
      blockTypes,
      reasoningOnly:
        blockTypes.includes('thinking') && !blockTypes.includes('text'),
    }
  );
  return {
    content: EMPTY_OUTPUT_FALLBACK_TEXT,
    // 与 BUG-A 同源：结构化标记供下游区分"模型产出/系统兜底"（禁止文案匹配 —— CS02）
    metadata: { emptyOutputFallback: true },
  };
}

/**
 * TAOR / 非流式路径的**终止提示**（2026-12-06，INV-EC-C2）。
 *
 * 该路径的 `TAORLoop.finalize()` 不产出消息，上层只取"最后一条 assistant"；当本轮以
 * 轮次上限 / 预算 / 熔断收尾且没有可见正文时，必须给一条**如实**的可操作提示 ——
 * 此前或落到 `buildEmptyReplyFallback`（"本次未能生成回复"），或因 `stopReason=aborted`
 * 被拼成"已按你的请求停止"（真机 `session_mxaxhbevc6e723c708`）。
 *
 * 与 `resolveTerminationOutput` **同一原因词表**（不新增状态词），只覆盖非流式收尾需要的
 * 子集；流式路径仍走 `resolveTerminationOutput`（文案更细分）。
 */
export function buildTaorTerminalNotice(
  reason: string | undefined
): string | undefined {
  switch (reason) {
    case 'max_turns':
      return '⚠️ 本轮已达到工具轮次上限，已停止继续探索。直接回复「继续」可接着推进，或把任务拆小后重试。';
    case 'budget_exhausted':
      return '⚠️ 本轮 token 预算已耗尽，已停止。请在「用量中心 → 日限额」放行后重发本条消息继续。';
    case 'circuit_breaker':
      return '⚠️ 检测到连续失败，本轮已熔断停止。请检查最近的错误后重试。';
    case 'timeout':
      return '⚠️ 本轮已达到总时长上限，已停止继续执行。';
    case 'no_progress':
      return '⚠️ 连续多轮没有进展，本轮已停止。请换一种思路或补充信息后重试。';
    // 2026-12-10：探索疲劳收敛（路径 A 后该原因码真实可达；TAOR 收尾无 finalize 消息）
    // 2026-12-11：补齐另两个收敛码 —— 此前它们落 `default` ⇒ 无提示 ⇒ 该轮无正文时
    // 被 `buildEmptyReplyFallback` 写成"本次未能生成回复"（把"主动收敛"说成"没回复"）。
    case 'exploration_fatigue':
    case 'explore_budget_exhausted':
    case 'read_reexplore':
      return (
        `⚠️ 已按收敛策略收尾（${describeConvergeReason(reason)}，避免继续空转）。` +
        '可直接回复「继续」接着推进，或把目标说得更具体。'
      );
    default:
      return undefined;
  }
}

/**
 * `max_turns` 的收尾提示（从 `resolveTerminationOutput` 外移，行为逐字不变；P3-2 降复杂度）。
 *
 * 达 maxIterations 时才附加：
 * 对标 hermes（2026-09-01）：有 onMaxIterations 生成的总结则输出"已自动总结当前进度"，
 * 无总结（请求失败/超时）回退为默认提示（CS03）。
 * B1（2026-09-01）：不依赖 phase==='completed'——达上限后 phase 可能非 completed，
 * 原条件导致提示被吞（实测达上限后最终消息仅 30 字符，用户无感知任务中断）。
 */
function maxTurnsNotice(input: TerminationOutputInput): {
  suffix: string;
  finishReason?: string;
  concurrentReasons?: TerminationReason[];
} {
  // 2026-12-10（真机 `session_mxhlesj1a944eadb81`）：强制收敛（探索疲劳等）不再改写
  // `maxIterations`（路径 A）⇒ 这里必须**先于** `iteration < maxIterations` 的早退判定，
  // 否则收敛场景（iteration 未达真实上限）会把文案吞掉。
  // 收敛时不再念"最大工具轮次限制"，也不再推 `/goal start`；用 concurrentReasons 保留归因。
  if (input.forcedConvergeReason) {
    const notice = buildForcedConvergeNotice({
      reason: input.forcedConvergeReason,
      stoppedAt: input.iteration,
      ...(input.maxIterationsSummary !== undefined
        ? { summary: input.maxIterationsSummary }
        : {}),
      loopDetected: input.loopDetected,
      ...(input.supersededConvergeReasons
        ? { supersededReasons: input.supersededConvergeReasons }
        : {}),
    });
    return {
      suffix: notice.suffix,
      // 2026-12-11：标记同样分家——收敛落**真实原因码**，不再统一写 `max_turns`
      //（旧值让前端/统计据 finishReason 判色时仍显示"轮次上限"）。
      finishReason: input.forcedConvergeReason,
      ...(notice.concurrentReasons.length > 0
        ? { concurrentReasons: notice.concurrentReasons }
        : {}),
    };
  }
  // 判别器把 `phase === 'truncated'`（输出长度截断）也归为 max_turns，但"轮次上限
  // 总结"只在真正达 maxIterations 时才有 ⇒ 文案以其为准（截断场景走下方统一兜底）。
  if (input.iteration < input.maxIterations) return { suffix: '' };
  // 跨 run 预算（spec §3.5 最小变体）：本段额度**就是**任务级 grant（可再至硬顶）
  // ⇒ 文案直接展示该值（单段运行与修复前逐字一致，既有用例不受影响）。
  let suffix = input.maxIterationsSummary
    ? `\n\n⚠️ 已达到最大工具轮次限制 (${input.maxIterations})，已自动总结当前进度：\n${input.maxIterationsSummary}`
    : `\n\n⚠️ 已达到最大工具轮次限制 (${input.maxIterations})，工具链提前终止。`;
  // G3（2026-09-25，`.trae/specs/long-task-routing.md`）：**长任务**触顶时给出
  // **可执行**的编排建议。载体选择（与 spec D2 的偏离，如实记录）：走**用户可见的
  // 收尾提示**而非模型可见的 steering —— ① 既有 `goal/injected` 载荷要求
  // `goalId` + 闭集 `templateKind`，非目标任务无法复用；② 新增事件类型与 spec N5 冲突；
  // ③ 该提示随最终助手消息落盘 ⇒ 无需新增模型可见输入（§1.6 红线面为零）。
  // 命令名事实来源：`/goal start`（command-registry 的 `goal` 命令，与
  // `POST /v1/pdca/start` 同链）；`OnboardHints.PDCA_EXPLICIT_ENTRY` 与本文案
  // 由用例断言保持一致（防第二处漂移）。
  if (input.isLongTaskSignal) {
    suffix +=
      '\n\n💡 该任务仍需多步推进？可改用编排分步执行：`/goal start <描述>`' +
      '（也可在新消息里说明"请分步做并自检"，我会自动升级为 PDCA）。';
  }
  // 二期 F2-5（治 N3，2026-09-23）：判别器顺序使 `max_turns` **先于** `loop_detected`，
  // 两者同时命中时（长任务里"既循环又到轮次上限"很常见）循环检测信息会被**整个吞掉**
  // （既无提示也无 metadata）⇒ 此处**并列上报**（不改变既有优先级的排序语义）。
  // 留痕（logger）在 settleTerminalState() 内，保证每轮只记一次（投影可重入）。
  if (input.loopDetected) {
    const ld = input.loopDetected;
    suffix += `\n\n（同时检测到工具调用循环 [${ld.detector}] ${ld.message}）`;
    // 一期 O1-1：与文案并列上报到**结构化字段**（此前只进文案，metadata 丢失该事实）。
    return {
      suffix,
      finishReason: 'max_turns',
      concurrentReasons: ['loop_detected'],
    };
  }
  return { suffix, finishReason: 'max_turns' };
}

/**
 * 二期 F2-1（2026-09-23 修复计划 §六）：终止输出**单一来源**，且判别**接线既有判别器**。
 *
 * 一期只做到"文案单点"（仍自行重写判别条件）；二期改为：
 *   1. 原因一律取自 `getTerminationReason()` ⇒ 消除"同一事实两套判据"；
 *   2. 文案由 `switch (reason)` **穷尽映射**，`default` 用 `never` 断言 ⇒ **新增
 *      `TerminationReason` 成员而不补文案会编译失败**。
 */
/**
 * 2026-12-11：**不叠加"接近轮次上限"读数**的收尾原因——这些已各自解释为何停下，
 * 再推 `/goal start` / 提醒收尾会自相矛盾（收敛 / 让出 / 用户中止 / 等批准）。
 */
const BUDGET_READOUT_SUPPRESSED_REASONS: ReadonlySet<string> = new Set([
  'max_turns',
  'exploration_fatigue',
  'explore_budget_exhausted',
  'read_reexplore',
  'yielded',
  'aborted',
  'system_aborted',
  'awaiting_approval',
]);

export function resolveTerminationOutput(
  input: TerminationOutputInput
): TerminationOutput {
  const reason = input.reason;
  let suffix = '';
  let finishReason: string | undefined;
  let concurrentReasons: TerminationReason[] | undefined;
  let emptyOutputFallback = false;
  /**
   * Q5（2026-11-30）：本轮的中止提示被「用户已发新消息」抑制 ⇒ **不得**再落空输出兜底
   *（否则旧消息拿到的是「⚠️ 本次未能生成回复」，比原提示更误导）。
   */
  let suppressedUserAbortNotice = false;
  /** 2026-12-11：让出轮（yield）——不参与"无正文"兜底（让出是设计行为，不是失败） */
  let yieldedTurn = false;

  switch (reason) {
    // 6. maxTurns 提示文案：达 maxIterations 时附加。
    // 对标 hermes（2026-09-01）：有 onMaxIterations 生成的总结则输出"已自动总结当前进度"，
    // 无总结（请求失败/超时）回退为默认提示（CS03）。
    // B1（2026-09-01）：不依赖 phase==='completed'——达上限后 phase 可能非 completed，
    // 原条件导致提示被吞（实测达上限后最终消息仅 30 字符，用户无感知任务中断）。
    case 'max_turns': {
      const notice = maxTurnsNotice(input);
      suffix = notice.suffix;
      if (notice.finishReason !== undefined) finishReason = notice.finishReason;
      if (notice.concurrentReasons)
        concurrentReasons = notice.concurrentReasons;
      break;
    }
    // 4. 循环检测提示
    case 'loop_detected':
      finishReason = 'loop_detected';
      suffix = `\n\n⚠️ 检测到工具调用循环 [${input.loopDetected?.detector ?? 'unknown'}] ${input.loopDetected?.message ?? ''}，任务提前终止。`;
      break;
    // L1（2026-09-06）：骨架 budget_exhausted phase（流式预算耗尽）附加原因提示——
    // 对齐 A3 截断/循环提示风格，避免用户看到"无正文直接中断"的困惑。
    //
    // 2026-10-16（台账 `BUDGET-EXHAUSTED-TERMINATION-COPY`）：**按事实区分三态**（此前两种
    // 语义完全不同的耗尽共用一句「已达到本轮 token 预算上限，工具链提前终止」，实测用户据此
    // 反复追问"为什么还会提前终止"）：
    //   · `loop`  = **上下文窗口**预算（`createStreamBudget`，`spent ≥ 92% × 窗口`）：不可放行续跑
    //     ⇒ 文案点明"窗口"并给**可执行出路**（发新消息 / 换大窗口模型）；
    //   · `daily` + **已挂起**：如实告诉用户"进度已保存 + 放行后自动续跑"（**不再说"提前终止"**）
    //     —— 否则与已实现的挂起续跑机制自相矛盾；
    //   · `daily` + 未挂起（开关关 / 无检查点）：给"放行后重发本条消息"的出路。
    // 兜底（无事实记录）保留原句，保证其它入口零回归。
    case 'budget_exhausted': {
      finishReason = 'budget_exhausted';
      suffix = budgetExhaustedSuffix(input);
      break;
    }
    // 2026-12-11（会话 `session_mxhtsz9ea02caf5fca`）：**强制收敛**的独立收尾分支。
    // 收敛不是失败、也不是"轮次耗尽"——正文由 `forcedConvergeNotice` 单一来源生成；
    // 若产出点已写 `lastError`（历史/其它生产者），以它为准（文案零回归）。
    // 必须自带正文兜底：收敛时 `lastError` 可能为空，空正文会被空输出护栏拒持久化。
    case 'exploration_fatigue':
    case 'explore_budget_exhausted':
    case 'read_reexplore': {
      finishReason = reason;
      const notice = buildForcedConvergeNotice({
        reason: input.forcedConvergeReason ?? reason,
        stoppedAt: input.iteration,
        ...(input.maxIterationsSummary
          ? { summary: input.maxIterationsSummary }
          : {}),
        loopDetected: input.loopDetected,
        ...(input.supersededConvergeReasons
          ? { supersededReasons: input.supersededConvergeReasons }
          : {}),
      });
      // 产出点已写 `lastError`（历史/其它生产者）时以它为准（文案零回归）；
      // 否则用统一收敛文案——必须非空，空正文会被空输出护栏拒持久化。
      suffix = input.lastError ? `\n\n${input.lastError}` : notice.suffix;
      // 主原因本身不算"并列"；同时命中的循环检测等仍结构化上报。
      const others = notice.concurrentReasons.filter((r) => r !== reason);
      if (others.length > 0) concurrentReasons = others;
      break;
    }
    // 2026-12-11：**让出 turn**（等待子代理结算）——不是完成、不是失败，也不追加收尾文案。
    // 必须显式消费该原因：否则会落到 `default` 的穷尽断言（运行时抛错）。
    case 'yielded':
      finishReason = 'yielded';
      // 让出轮可能没有可见正文（本轮只产出了工具调用）⇒ 不得触发"本次未能生成回复"兜底。
      yieldedTurn = true;
      break;
    // P4（2026-09-01）：error 终止时附加 lastError——no_progress 熔断/电路熔断的
    // 降级提示此前只 yield 了 error 事件、finalize 未附加（assistantMessage 空正文时
    // 用户看不到任何原因，实测熔断后仅 24 字符）。此处统一附加。
    // P8（2026-09-01）：不再加 ⚠️ 前缀——降级/部分完成是正常收尾（需用户提供信息的
    // 协作请求），前端对 ⚠️ 开头的消息有警告样式，用户误以为系统异常。
    case 'error':
    // 二期 O2-1（2026-09-24）：`error` 细分后的 5 类**共用"透传 lastError"的正文策略**
    // ——各产出点写入的 lastError 本身已是该场景的可操作文案（P1/P8/P12 已调优，不动文案）；
    // 但 `finishReason` **各自如实落 metadata** ⇒ 下游（统计/前端归因/审计/目标层）可据
    // metadata 区分"无进展熔断 / 探索疲劳 / 电路熔断 / 推理错误 / 内部异常"，不再只有 error。
    case 'reasoning_error':
    case 'no_progress':
    case 'circuit_breaker':
    // LRO-09 步骤 3（2026-10-26）：环境阻塞同属 `error` 族「透传 lastError」策略
    //（lastError 由产出点写成可操作结论：哪条规则/哪个门、如何放行）。
    case 'environment_blocked':
    case 'internal_error':
      finishReason = reason;
      // ⚠️ **新增 `error` 类相位必须同批写入 `state.lastError`**（台账 S15 约束，2026-10-08 取证）：
      // 本条正文**即由该字段透传**；若为空 ⇒ 助手消息正文为空 ⇒ 被 `ChatManager._addAndPersistMessage`
      // 的"空正文护栏"拒持久化（`ChatManager.ts:1600-1621`）⇒ 该轮**在会话历史中消失**（用户只看到流式提示语）。
      // 现状：5 个产出点均写可操作文案，且 `tests/chat/reactToolLoop-termination-o2.test.ts` 逐相位断言正文含之。
      suffix = input.lastError ? `\n\n${input.lastError}` : '';
      break;
    // 二期 O2-1：系统中止 ⇒ 明确"这不是你点的停止"（此前文案是"已按你的请求停止"）
    case 'system_aborted':
      finishReason = 'system_aborted';
      suffix = SYSTEM_ABORTED_SUFFIX;
      break;
    // 一期 F1-3（2026-09-23）：用户主动停止——此前无对应分支，若此时尚无正文
    // ⇒ 落盘空消息（用户点"停止"却拿到一片空白）。
    // Q5（2026-11-30）：停止与新消息同刻到达 ⇒ 不再把「已停止」写回旧消息。
    case 'aborted':
      if (
        shouldSuppressUserAbortNotice({
          terminationReason: reason,
          messages: input.messages,
          assistantMessageId: input.assistantMessageId,
        })
      ) {
        suppressedUserAbortNotice = true;
      } else {
        suffix = USER_ABORTED_SUFFIX;
      }
      break;
    // P0-3（2026-11-10）：循环守卫细分后的**专属文案**。
    // 此前两者都折叠进 `aborted` ⇒ 用户看到"已按你的请求停止"（其实并不是他停的），
    // 也无法判断该"继续"还是"换说法/换文件"。
    case 'no_tool_call':
      finishReason = 'no_tool_call';
      suffix =
        '\n\n⚠️ 本轮模型连续多轮只输出文本、没有调用任何工具，已停止以避免空转。' +
        '可直接回复「继续」，或把目标说得更具体（要产出什么文件/执行什么命令）。';
      break;
    case 'io_loop':
      finishReason = 'io_loop';
      suffix =
        '\n\n⚠️ 检测到对同一文件的重复读写循环（已读写多次仍无新结果），已停止以避免空转。' +
        '请指明具体文件或调整目标后再试。';
      break;
    // 二期 F2-2（2026-09-23）：会话级总时长上限——此前该支不置相位，被判别器误判为
    // 'completed' ⇒ 用户看到"正常完成"却拿不到任何结论；并如实交代被丢弃的工具调用。
    case 'timeout': {
      suffix = timeoutSuffix(input);
      break;
    }
    // 三期 F3-2（2026-09-23）：上下文压缩失败/停滞 ⇒ 明确告知"为何停下"。
    // 此前该路径只 `return false`，phase 落 `completed` ⇒ 收尾文案与压缩无任何关联
    //（有正文时连兜底都不给，用户只看到"莫名其妙结束了"）。
    case 'compaction_failed':
      suffix = `\n\n⚠️ 上下文压缩未能生效（连续压不动且上下文已吃紧），本轮已停止继续执行。你可以重试、精简上下文，或新开一个会话继续。`;
      break;
    // N-13（2026-11-06 真机长程任务）：输出预算被推理耗尽（截断续接额度已用尽）。
    // 此前该形态静默落通用兜底 —— 用户只看到"本次未能生成回复"，看不出是预算问题，
    // 也无从知道"直接回复继续即可"。
    case 'output_budget_exhausted':
      finishReason = 'output_budget_exhausted';
      suffix =
        `\n\n⚠️ 本轮输出预算被推理耗尽（模型把输出额度花在思考上，正文/文件内容还没写完）` +
        `，截断续写额度也已用尽。已写入的文件不会丢失：直接回复「继续」即可接着写剩余部分；` +
        `若反复出现，建议换用输出额度更大的模型。`;
      break;
    // 2026-11-06（审批根因簇 P0-2）：等待审批不是失败也不是完成——必须在收尾文案里
    // 明确告诉用户"批准后会自动继续"，否则用户只看到一段莫名其妙的停顿。
    case 'awaiting_approval':
      finishReason = 'awaiting_approval';
      suffix = `\n\n${AWAITING_APPROVAL_NOTICE}`;
      break;
    // 无专属文案的原因（正常完成 / 其余子类专属 stop reason）：是否兜底取决于正文是否
    // 为空 —— 见下方统一兜底（一期 F1-1）。
    case 'completed':
    case 'verifier_escalate':
    case 'diminishing_returns':
    // RC-3 / D10（2026-12-07）：任务未收尾不追加收尾文案 —— 任务卡/浮动栏已给出
    // 「已结束（x/y，N 项未完成）」，此处再叠一段会重复。
    case 'todo_unfinished':
      break;
    default: {
      // 二期 F2-1：**穷尽断言** —— 新增 TerminationReason 成员而未在此补文案 ⇒ 编译失败
      const exhaustive: never = reason;
      throw new Error(
        `reactToolLoop:unhandled termination reason (${String(exhaustive)})`
      );
    }
  }

  // 一期 F1-1：无提示且正文为空 ⇒ 兜底（"正常结束但零文本"此前是静默空白，即本 BUG 现象）。
  // Q5（2026-11-30）：中止提示被"新消息已到"抑制时**不兜底**（旧轮保持无提示即可）。
  if (!suffix && !suppressedUserAbortNotice && !yieldedTurn) {
    const rawContent = input.assistantMessageContent;
    // BUG-E（2026-10-27 真机长程任务）：结构化内容**不再一律视为有正文** —— 实测长程任务
    // 收尾时 `content` 是空数组 / 只含 tool_call 块，旧判定 `Array.isArray ⇒ true` 直接跳过
    // 兜底 ⇒ 落库 `fullContentLength=0`，用户看不到任何答复（"跑了几千次工具调用、正文 0"）。
    if (!hasVisibleAssistantText(rawContent)) {
      suffix = EMPTY_OUTPUT_FALLBACK_TEXT;
      // BUG-A（2026-10-27）：把"这是兜底文案而非模型产出"结构化，供下游（PDCA 升级等）
      // 做判定——**不得**靠比对文案（CS02）。
      emptyOutputFallback = true;
      // N-2（2026-11-06 真机长程任务）：兜底轮**不是正常完成**（此前 metadata.finishReason
      // 为空 ⇒ 出口报 `stop` ⇒ 下游按"正常结束"处理）。落结构化终止原因，刷新后的事件回放
      // 也能看到"这轮没有模型产出"。已有值（如 circuit_breaker）不覆盖。
      finishReason = finishReason ?? 'empty_output';
      // T-⑥08（2026-10-02 实证）：该兜底触发时**此前不落任何诊断字段** —— 实测会话里
      // 4 次命中的助手消息 `finishReason` / `tokenUsage` / `startedAt` **全为 null**，
      // 导致"高频空回复"无法归因（其中 3 次是"只出思考、无正文"）。此处补一条结构化
      // 诊断日志（**只加日志，不改文案** —— 文案受"流式补发与落库逐字一致"回归守卫）。
      const blocks = Array.isArray(rawContent) ? rawContent : [];
      const blockTypes = Array.from(new Set(blocks.map((b) => b.type)));
      logger.warn(
        'reactToolLoop:emptyOutputFallback（本轮无可见回复，已落兜底文案）',
        {
          finishReason,
          reason,
          concurrentReasons,
          blockTypes,
          /** 只产出了思考、没有正文 —— 空回复的一个具体可诊断形态 */
          reasoningOnly:
            blockTypes.includes('thinking') && !blockTypes.includes('text'),
        }
      );
    }
  }

  // P2（2026-12-06）：接近工具轮次上限时给用户可见读数（不只在日志/steering 里）。
  // 2026-12-11：**已解释过为何停下**的收尾不再叠加这段——
  //   · `max_turns` 有专属触顶文案；
  //   · 收敛（疲劳 / 预算 / 重读）已有"收敛策略"正文 + 「继续」出路，再推 `/goal start` 自相矛盾；
  //   · `yielded`（让出）/ `aborted`（用户停）/ `awaiting_approval`（等批准）不是"快撞上限"语境。
  const budgetReadoutSuppressed = BUDGET_READOUT_SUPPRESSED_REASONS;
  const budget = input.toolBudget;
  if (
    budget &&
    budget.maxTurns > 0 &&
    !budgetReadoutSuppressed.has(input.reason)
  ) {
    const percent = Math.round((budget.consumedTurns / budget.maxTurns) * 100);
    if (percent >= 80) {
      suffix +=
        `\n\n⚠️ 本轮工具轮次已用 ${budget.consumedTurns}/${budget.maxTurns}` +
        `（约 ${percent}%），累计工具调用 ${budget.toolCalls} 次。` +
        '接近上限时建议先收尾；如需分步推进，可使用 `/goal start <描述>`。';
    }
  }

  return {
    suffix,
    finishReason,
    reason,
    concurrentReasons,
    emptyOutputFallback,
  };
}

/**
 * 二期 N2（2026-09-23 修复计划 §六）：终止原因 ⇒ 目标层原因码（`null` = 正常完成，无需落目标）。
 *
 * 映射原则：**语义等价才共用原因码**。`loop_detected` 表示"真·无进展"（推进
 * `no_progress_streak`）；其余四类在语义上都不是"无进展" ⇒ 走"只记录"路径。
 * `compaction_stalled` 不在此表 —— 它由 `onIncompleteTurn` 直接落（压缩停滞的判点在那里）。
 */
export function mapTerminationToGoalReason(
  reason: TerminationReason
): GoalTurnReason | null {
  switch (reason) {
    case 'loop_detected':
      return 'turn_error';
    case 'max_turns':
      return 'turn_limit';
    case 'timeout':
      return 'turn_timeout';
    case 'budget_exhausted':
      return 'turn_budget_exhausted';
    case 'error':
      return 'turn_interrupted';
    // 二期 O2-1（2026-09-24）：**真·无进展**（轮签名重复熔断 / 连续全失败电路熔断）
    // ⇒ 与 `loop_detected` 同语义，**推进** `no_progress_streak`。此前它们折叠进 `error`
    // ⇒ 映射成 `turn_interrupted`（只记录、不计数），使"最该计数的无进展"失效（G1）。
    case 'no_progress':
    case 'circuit_breaker':
      return 'turn_error';
    // LRO-09 步骤 3（2026-10-26）：环境阻塞**不是**模型无进展（模型可能完全正确，
    // 是环境不放行）⇒ 只记录、不推进 `no_progress_streak`，避免把环境故障记成目标退化。
    case 'environment_blocked':
      return 'turn_interrupted';
    // P0-3（2026-11-10）：循环守卫细分 —— 语义与 `environment_blocked` 同档（只记录）。
    // 是否推进 `no_progress_streak` 属目标层策略调整，未在本批改动（避免行为漂移）。
    case 'no_tool_call':
    case 'io_loop':
      return 'turn_interrupted';
    // 二期 O2-1：其余细分成员都不是"无进展" ⇒ 只记录（见 N2 语义边界）
    case 'reasoning_error':
    case 'exploration_fatigue':
    // 2026-12-11：探索预算触顶 / 重读收敛与探索疲劳同档（只记录，不推进 no_progress_streak）。
    case 'explore_budget_exhausted':
    case 'read_reexplore':
    case 'internal_error':
      return 'turn_interrupted';
    case 'aborted':
      return 'user_aborted';
    // 二期 O2-1：系统中止 ≠ 用户主动放弃 ⇒ 独立原因码（只记录）
    case 'system_aborted':
      return 'system_aborted';
    // N-13（2026-11-06）：输出预算被推理耗尽 —— 不是"模型无进展"，也不是用户中断，
    // 按"本轮被中断"记录（只记录，不推进 no_progress_streak）。
    case 'output_budget_exhausted':
      return 'turn_interrupted';
    // 三期 F3-2：压缩停滞**已由 `onIncompleteTurn` 直接落** `compaction_stalled`
    //（判点在压缩停滞处）⇒ 此处返回 null，避免同一次终止落两次目标状态。
    case 'compaction_failed':
      return null;
    // 正常完成 / 其余子类专属 stop reason：不落目标
    case 'completed':
    case 'verifier_escalate':
    case 'diminishing_returns':
    // 2026-11-06（审批根因簇 P0-3）：等待审批是**中性暂停**（用户侧有待办），
    // 不是无进展也不是中断 ⇒ 不落目标原因码，避免把暂停记成目标退化。
    case 'awaiting_approval':
    // RC-3 / D10（2026-12-07）：任务未收尾属正常收口（会话可继续），不落目标退化。
    case 'todo_unfinished':
      return null;
    // 2026-12-11：让出等待子代理结算 —— 不是无进展、也不是中断，不落目标原因码。
    case 'yielded':
      return null;
    default: {
      // 穷尽断言：新增 TerminationReason 成员而未在此映射 ⇒ 编译失败
      const exhaustive: never = reason;
      throw new Error(
        `reactToolLoop:unhandled goal turn reason (${String(exhaustive)})`
      );
    }
  }
}
