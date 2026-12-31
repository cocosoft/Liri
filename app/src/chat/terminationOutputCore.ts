/**
 * 终止输出核心常量与 TurnDisposition 解析（P2 切片 9 / issue #1410 自 terminationOutput.ts 抽出）
 */
import type { TerminationReason } from '@modules/query';
import {
  facetForTerminationReason,
  LOOP_OUTCOME_ABORTED,
  LOOP_OUTCOME_FAILED,
  LOOP_OUTCOME_SUCCESS,
  type LoopFacet,
} from '@openliri/infra/system/loopFacets';
import { AWAITING_APPROVAL_NOTICE } from '@shared/types';
import { TRANSIENT_AWAITING_APPROVAL } from './services/ToolExecutionService.js';
import { DataSessionStatus } from '@modules/session/types/session.js';
/**
 * 一期 F1-1（2026-09-23）："正常结束但零文本"的兜底文案（原文案受逐字回归守卫）
 *
 * N-11（2026-11-06 真机长程任务）：补一句**可继续**的指引 —— 实测长程任务里空回复前
 * 往往已经写出部分文件（`output/mario-verify/index.html` 等），旧文案只说"请重发消息"，
 * 用户不知道产物还在、也不知道能原地续跑。
 */
/** 中止类终止原因（用户主动停止 / 系统侧中止）：不得再触发长任务自动接管 */
export function isAbortTerminationReason(
  reason: TerminationReason | string | undefined
): boolean {
  return reason === 'aborted' || reason === 'system_aborted';
}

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
