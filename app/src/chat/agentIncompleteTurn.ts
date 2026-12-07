// MIT License
// Copyright (c) 2026 190615273@qq.com

/**
 * agentIncompleteTurn —— 不完整回合检测与续接注入（ReActToolLoop 拆分批 U-22/S1）
 *
 * **来源**：从 `ReActToolLoop.ts` 外移 `onIncompleteTurn`（106 行）与 4 条续接指令常量。
 *
 * **职责（单一：本轮"没给出可用答案"时，是否再给一次机会）**：
 *   - 已产出 tool_calls ⇒ 不接管（超时被丢弃时显式留痕）；
 *   - 空回复 / 只思考 / 只计划 / 截断 ⇒ 注入对应续接指令（每类至多 1 次）；
 *   - 截断 + 收敛 steering / 压缩停滞 ⇒ **不续接**（交付当前部分文本，避免膨胀空转）。
 *
 * **行为等价**：文案常量、判定顺序、日志字段与阈值**逐字未变**。
 */

import { getLogger } from '@openliri/infra/monitoring';
import type { ReasonResult, ToolCallEntry } from '@modules/query';
import type { GoalTurnReason } from '@modules/tasks';
import {
  createFragment,
  FRAGMENT_KIND_FIELD,
  renderFragment,
} from '@modules/context';

import type { ToolLoopContext } from './ToolLoopRunner';
import { CONTINUATION_TEMPLATES } from '@openliri/infra/constants/goalTemplates';
import { stripThinkResponseTags } from './services/context/thinkTags';

const logger = getLogger('chat:reactToolLoop');

/** 不完整回合重试指令（对标 openclaw incomplete-turn.ts:172-179，2026-09-01） */
const EMPTY_RESPONSE_RETRY_INSTRUCTION = CONTINUATION_TEMPLATES.empty;
const REASONING_ONLY_RETRY_INSTRUCTION = CONTINUATION_TEMPLATES.reasoning;
const PLANNING_ONLY_RETRY_INSTRUCTION = CONTINUATION_TEMPLATES.planning;
/** 输出被 max_tokens 截断的续接指令（2026-09-03）：不再重复已输出内容/思考，直接续完被截断的部分 */
const TRUNCATED_RESPONSE_RETRY_INSTRUCTION = CONTINUATION_TEMPLATES.truncated;
/** planning-only 启发式判定：纯计划陈述模式（保守，避免误判正常回答） */
const PLANNING_ONLY_RE =
  /(?:以下(?:是)?(?:我(?:的)?)?(?:执行)?计划|我的计划(?:如下|是)|\bplan(?:\s*:|\s+is|\s+to)\b|步骤\s*[:：]|接下来(?:我)?(?:将|会))/i;

/**
 * 工具调用标记泄漏到正文的判据（2026-11-06）
 *
 * 真机（`session_mw4n94q10d049b6b3e`，07:31:08Z）：模型把工具调用写成正文 ——
 *   `<bash">\n<parameter name="command">cd && dir /b</｜｜DSML｜｜ parameter>\n</invoke>…`
 * 响应 `hasToolCalls=false` ⇒ 本轮没有任何工具被执行，但正文非空 ⇒ 旧判据视为"已完成"，
 * 用户拿到一段垃圾，且这段垃圾还会被 PDCA 当作任务描述继续下发。
 *
 * 判据刻意收窄（不碰正常正文）：只认 DeepSeek 特殊 token 残渣 `｜｜DSML｜｜`、
 * 标签名后跟多余引号的畸形开标签（如 `<bash">`），以及**成对出现的伪工具标签块**
 * （如 `<bash><command>…</command></bash>`）—— 两者都不会出现在合法正文里。
 *
 * 2026-12-04（真机 `session_mx750bpp9ba2bf2918`）：模型把调用写成
 *   `<bash>\n<command>dir "E:\…"</command>\n</bash>`
 * 旧判据只认 `<bash">`（引号形态）⇒ 该轮被当正常回答交付，用户感知"只回复一次"。
 * 因此补「伪工具标签块」形态；用成对结构（而非任意 `<bash>`）避免误伤正文里引用标签的正常回答。
 */
const LEAKED_TOOL_MARKUP_RE =
  /｜｜\s*DSML\s*｜｜|<[a-z_]+"\s*>|<(?:bash|powershell)[^>]*>\s*<(?:command|parameter)\b|<(?:command|parameter)\b[^>]*>[\s\S]*?<\/(?:command|parameter)\s*>/i;
/** 工具调用标记泄漏的续接指令（每轮至多 1 次） */
const MALFORMED_TOOL_MARKUP_RETRY_INSTRUCTION =
  '上一轮响应把工具调用写成了正文标记（如 <bash>、</｜｜DSML｜｜ …>），系统无法解析，' +
  '因此没有执行任何工具。请改用**标准工具调用**重新发起同样的操作，不要在正文中书写工具调用标签。';

/**
 * 2026-11-21（P2-1 可选强制，一次性）：终稿已给出但 todo 仍有未完成项 ⇒ 收尾提醒。
 *
 * 真机实测（`session_mwpit6sk32d12fe50b`）：6 步任务最终只写 2 次 todo，最后一次停在第 5 项
 * `in_progress` ⇒ 侧栏长期 `4/6`。本 guard **只提醒模型按真实情况收尾**，不替它改状态
 * （不伪造 `completed`，D4 / CS02）；每轮至多 1 次，防死循环。
 */
const TODO_FINALIZE_INSTRUCTION =
  '你的答复已经给出，但任务清单里仍有未完成项。请**按真实情况收尾**：' +
  '① 只有**实际完成并核验过**的项才标 completed；失败或被截断的项标 failed；' +
  '标记 completed 时，可在该项 `metadata.evidenceToolCallIds` 附上所用工具调用 id（便于系统核验）；' +
  '② 未做/放弃的项说明原因（不要标为 completed）；' +
  '③ 若任务仍需继续，直接发起下一步工具调用；' +
  '④ **不要重复已给出的正文/答案**，只用一两句话说明收尾状态。';

/**
 * N-11（2026-11-06 真机长程任务）：空回复的**第 2 次**续接指令（升级版）。
 *
 * 真机证据（`session_mw4vwtmp38957bec2f` / `session_mw4xuwg25a18fa4e70`）：同一任务 3 轮里
 * 出现 3 次"零可见输出"，而旧实现每类只重试 1 次 ⇒ 第一次重试若是空，直接落兜底文案，
 * 回合"看着结束、其实没交付"。第二次改用**只做一件事**的硬指令，别再给一次空转机会。
 */
const EMPTY_OUTPUT_ESCALATED_INSTRUCTION =
  '你连续两轮没有任何可见输出。现在**只做一件事**：' +
  '① 如果任务还有未完成的步骤，立刻发起下一步工具调用；' +
  '② 否则用一两句话说明当前状态（已完成什么、还剩什么）。' +
  '不要输出空内容，也不要只做推理。';

/**
 * N-13（2026-11-06 真机长程任务）：判定"截断是预算被推理耗尽"的阈值。
 *
 * 依据：三次长程任务的截断轮 `thinkingChunkCount` 314 / 97 而 `textChunkCount` 0~71，
 * 且 `partial_tool_calls` 为空（正文/参数根本没开始写）。取 0.8 覆盖这些形态，
 * 同时不会把"正文写了一半被截断"（比例低）误判成推理型。
 */
const REASONING_TRUNCATED_RATIO = 0.8;

/**
 * N-13：**推理型截断**的续接指令 —— 与通用截断文案的区别是"明确要求停止推理"。
 *
 * 通用文案只说"从断点继续"，而推理型截断的断点本身就在思考里，模型很容易再想一遍、
 * 再次把预算耗光（真机两次都这样）。这里直接给出唯一允许的两种动作。
 */
const TRUNCATED_REASONING_RETRY_INSTRUCTION =
  '你上一次的输出在**推理阶段**就被输出长度上限截断了（正文/工具参数还没开始写）。' +
  '现在停止继续推理：直接发起下一步工具调用（例如分块写文件），或用一句话给出结论。' +
  '不要展开分析，也不要复述刚才的思考。';

/**
 * N-1（2026-11-06 真机长程任务）：截断发生在 `file_write` 参数里时，取出被写的目标文件。
 *
 * 真机证据（`session_mw4vwtmp38957bec2f`）：两轮都在写 `output/mario/game.js` 时命中
 * `incomplete_turn_retry kind=truncated`；原来的截断续接文案是**通用**的，模型重试时
 * 丢掉写入目标（第二轮改去做 `dir /b`），任务在原地中断、`game.js` 永远没写出来。
 *
 * 只从半截 JSON 前缀里取 `file_path`（不解析 `content`，那部分本来就是残缺的）。
 */
function extractTruncatedWriteTarget(
  partial: readonly ToolCallEntry[] | undefined
): string | null {
  if (!partial?.length) return null;
  for (const call of partial) {
    if (call.name !== 'file_write') continue;
    const raw = (call.input as { _raw?: unknown } | undefined)?._raw;
    if (typeof raw !== 'string') continue;
    const matched = /"file_path"\s*:\s*"((?:[^"\\]|\\.)*)"/.exec(raw);
    if (!matched) continue;
    try {
      return JSON.parse(`"${matched[1]}"`) as string;
    } catch {
      return matched[1];
    }
  }
  return null;
}

/** 截断发生在写文件时的定向续接指令（比通用文案多：目标文件 + 分块写入 + 禁止改做探索） */
function buildTruncatedWriteInstruction(filePath: string): string {
  return (
    `你上一次的输出在调用 file_write 写「${filePath}」时被输出长度上限截断，` +
    '这段内容**没有写入磁盘**（参数不完整，系统不会执行它）。\n' +
    '请改用**分块写入**继续：先用 file_write 写第 1 块（建议 ≤150 行），' +
    '成功后再用 file_write 的 append:true 逐块追加，直到写完；' +
    '不要重写整个文件，也不要去列目录/探索环境来代替写入。'
  );
}

export interface IncompleteRetries {
  empty: number;
  reasoning: number;
  planning: number;
  truncated: number;
  /** 工具调用标记泄漏到正文（2026-11-06） */
  malformed: number;
  /** 2026-11-21（P2-1）：终稿后仍留未完成 todo 的收尾提醒（每轮至多 1 次） */
  todoFinalize: number;
}

/**
 * 重试计数初值：**同时**用于 `ReActToolLoop` 的字段初始化与 `resetRunState()` 重置，
 * 避免新增分类时只加字段、漏加清零（该类此前正是"只初始化不重置"导致整轮失效）。
 */
export const INITIAL_INCOMPLETE_RETRIES: IncompleteRetries = {
  empty: 0,
  reasoning: 0,
  planning: 0,
  truncated: 0,
  malformed: 0,
  todoFinalize: 0,
};

export interface AgentIncompleteTurnDeps {
  sessionId: string;
  /** 当前相位（`timeout` ⇒ 丢弃工具调用需要留痕） */
  phase: string;
  droppedToolCallsAtStop: number;
  lastRoundHadThinking: boolean;
  convergeSteeringPrompted: boolean;
  /** 压缩停滞（压不动且吃紧） */
  compactionStalled: boolean;
  consecutiveCompactNoEffect?: number;
  lastCompactRatio?: number;
  /**
   * 2026-11-21（P2-1）：当前未完成 todo 项数（读扩容快照）。
   * 缺省 ⇒ 不启用收尾提醒（纯单测 / 无 todo 场景零行为）。
   */
  getUnfinishedTodoCount?: () => number;
  /**
   * RC-3 / D10（2026-12-07）：终稿完整、但仍有未完成 todo 且一次性收尾提醒**已用过**
   * ⇒ 置终态相位 `todo_unfinished`（回合归因不再写成 completed）。
   */
  setPhaseTodoUnfinished?: () => void;
  /** 本轮 LLM 输入消息（就地 push 续接指令） */
  messages: Record<string, unknown>[];
  /** 登记终止副作用 promise（供 `flushTerminalSettlement` await） */
  setTerminalSettle: (promise: Promise<void>) => void;
  settleGoalForTurnNow: (reason: GoalTurnReason) => Promise<void>;
  /** 每类重试计数（与宿主共享同一对象 ⇒ 就地累加即生效） */
  incompleteRetries: IncompleteRetries;
  setBoostNextReasonMaxTokens: (value: boolean) => void;
  setSupersedeNextRoundText: (value: boolean) => void;
  /** 置相位 `compaction_failed`（收尾文案据此说明"为何停下"） */
  setPhaseCompactionFailed: () => void;
  /** N-13（2026-11-06）：置相位 `output_budget_exhausted`（截断续接额度用尽 + 预算被推理耗尽） */
  setPhaseOutputBudgetExhausted: () => void;
}

/** 不完整回合类别（`null` = 完整回合） */
type IncompleteTurnKind =
  | 'empty'
  | 'reasoning'
  | 'planning'
  | 'truncated'
  | 'malformed'
  | null;

/**
 * 不完整回合**分类**（从 `onIncompleteTurn` 外移，纯函数、判据顺序逐字不变；P3-2 降复杂度）。
 *
 * 判据顺序即优先级（先前置者胜出）：
 *   ① 截断（`finishReason=max_tokens`）
 *   ② 正文是工具调用标记残渣
 *   ③ 空回复 / ④ 只思考无可见答案 / ⑤ 只计划不行动
 */
function classifyIncompleteTurn(
  result: ReasonResult<ToolLoopContext>,
  text: string,
  hadThinking: boolean
): IncompleteTurnKind {
  // 修复（2026-09-03）：输出被长度限制截断（finishReason=max_tokens）是最常见的
  // "任务中断"伪装——模型没写完就被预算打断且未产出 tool_calls。此前该信号被
  // reason() 改写为 'stop' 且此处无截断分支 → 直接 finalize → 用户看到"才提要求就中断"。
  if (result.finishReason === 'max_tokens') return 'truncated';
  // 2026-11-06：工具调用被写成正文标记（DSML 残渣 / `<bash">`）⇒ 本轮零工具执行，
  // 正文是垃圾。旧判据会当"已完成"直接交付，且这段垃圾还会被 PDCA 当成任务描述。
  if (LEAKED_TOOL_MARKUP_RE.test(text)) return 'malformed';
  if (!text && !hadThinking) return 'empty'; // 空回复
  if (!text && hadThinking) return 'reasoning'; // 只思考未给出可见答案
  if (text && PLANNING_ONLY_RE.test(text)) return 'planning'; // 只描述计划未行动（保守启发式）
  return null;
}

/**
 * P2-1（2026-11-21）+ RC-3/D10（2026-12-07）：终稿后仍有未完成 todo 的处置。
 *
 * - 第一次：注入一次性收尾提醒，返回 `true`（骨架再给一轮）；
 * - 提醒已用过：置终态相位 `todo_unfinished` 并放行（归因如实，不写成 completed）。
 * 只提醒/归因，**不替模型改状态**（不伪造 completed）。
 */
function handleUnfinishedTodos(
  deps: AgentIncompleteTurnDeps,
  unfinished: number
): boolean {
  if (unfinished <= 0) return false;
  if (deps.incompleteRetries.todoFinalize < 1) {
    deps.incompleteRetries.todoFinalize++;
    deps.messages.push({
      role: 'user',
      content: renderFragment(
        createFragment({ kind: 'system', text: TODO_FINALIZE_INSTRUCTION })
      ),
      [FRAGMENT_KIND_FIELD]: 'system',
    } as Record<string, unknown>);
    logger.info('reactToolLoop:todo_finalize_retry', {
      sessionId: deps.sessionId,
      unfinished,
    });
    return true;
  }
  deps.setPhaseTodoUnfinished?.();
  return false;
}

/** 对标 openclaw（2026-09-01）：不完整回合检测——空回复 / 只思考无答案 / 只计划不行动，
 *  注入重试指令（每类最多 1 次，防死循环）让骨架再给一次机会。 */
export async function onIncompleteTurn(
  result: ReasonResult<ToolLoopContext>,
  deps: AgentIncompleteTurnDeps
): Promise<boolean> {
  if (result.toolCalls.length > 0) {
    // 二期 F2-0（2026-09-23 修复计划 §六）：**统一两处对立判据** —— 本轮已产出 tool_calls
    // 通常不属"不完整回合"，不该由本钩子接管；但若本轮是**外部拦停**（超时），这批调用
    // 已被丢弃 ⇒ 必须**显式留痕**（结构化日志 + 收尾文案），不得静默消失。
    if (deps.phase === 'timeout' && deps.droppedToolCallsAtStop > 0) {
      logger.warn('reactToolLoop:tool_calls_dropped_on_stop', {
        sessionId: deps.sessionId,
        reason: 'timeout',
        droppedToolCalls: deps.droppedToolCallsAtStop,
        toolNames: result.toolCalls.map((tc) => tc.name),
      });
    }
    return false;
  }
  // 2026-10-27 实测（会话 `session_mvoqs1ho875ea6b95e`）：模型终稿**只含 `<think>…</think>`**、
  // 无任何正文时，`result.text` 非空 ⇒ 原判据判为"已完成" ⇒ 用户拿到空回答，且不会重试。
  // 现按**可见正文**（剥离 think/response 标签后）判定完整性。
  const rawText = (result.text ?? '').trim();
  const text = stripThinkResponseTags(rawText).trim();
  // 2026-11-09（真机 SMOKE，deepseek-v4-flash 非流式工具轮）：有些 provider 把思考**内联**在
  // `content` 里（`<think>…</think>`）而不发 thinking chunk ⇒ `lastRoundHadThinking` 恒为 false，
  // 「只思考、无可见答案」被误判成「空回复」，重试文案也就指错了方向（让模型"再输出一次"，
  // 而不是"别只想着，给结论"）。判据补齐：原始正文非空、剥离标签后为空 ⇒ 确实只思考了。
  const hadThinking =
    deps.lastRoundHadThinking || (rawText.length > 0 && text.length === 0);

  const kind = classifyIncompleteTurn(result, text, hadThinking);
  if (!kind) {
    // 2026-11-21（P2-1，一次性）：终稿看起来完整，但 todo 仍有未完成项 ⇒ 提醒收尾一次；
    // 提醒用尽仍未收尾 ⇒ RC-3/D10：归因 todo_unfinished（见 handleUnfinishedTodos）。
    return handleUnfinishedTodos(deps, deps.getUnfinishedTodoCount?.() ?? 0);
  }
  // R4（2026-09-16）：已注入强制收尾 steering（接近上限）后，截断输出**不再续接重发**——
  // 续接会用放大后的 maxTokens 重发并加剧上下文膨胀；此时直接取当前部分文本作为最终
  // 交付（收敛场景下"有残缺结论"优于"为求完整继续膨胀/空转"）。
  if (kind === 'truncated' && deps.convergeSteeringPrompted) {
    logger.info('reactToolLoop:truncated_converge_no_continue', {
      sessionId: deps.sessionId,
      textPreview: text.slice(0, 80),
    });
    return false;
  }
  // 压缩失败暂停续接（2026-09-22）：压缩已连续压不动 **且** 上下文确实吃紧 ⇒
  // 续接会按「放大后的 maxTokens + 压不下来的上下文」重发，只会加剧膨胀与空转。
  // 发送前虽有 `truncateApiMessages` 硬截断兜底（`MessageContextPipeline.ts:291`），
  // 但那是"削足适履"（丢掉旧消息）而非真压缩 ⇒ 不宜以此为由继续续接。
  // 处置与 R4 一致：直接取当前部分文本交付 —— "有残缺结论"优于"继续膨胀/空转"。
  if (kind === 'truncated' && deps.compactionStalled) {
    logger.warn('reactToolLoop:truncated_compaction_stalled_no_continue', {
      sessionId: deps.sessionId,
      consecutiveNoEffect: deps.consecutiveCompactNoEffect,
      lastCompactRatio: deps.lastCompactRatio ?? null,
      textPreview: text.slice(0, 80),
    });
    // P1-4（B2-4，2026-09-23）：压缩停滞**落 Goal** —— 此前只"暂停本轮续接"，
    // 目标层看不到"为何停下"（缺口 X9）。连续 3 次 ⇒ 终态 `failed` ⇒ **续接有界**
    //（D7：否则"落 blocked → 续接 → 又压缩失败"会成死循环）。
    // 三期 F3-1：本处（循环中途）**不再 `void` 显式 detach** —— 二期 O2-2（2026-09-24）
    // 把它**登记进 `_terminalSettle`**：与 `settleTerminalState()` 同机制，由
    // `flushTerminalSettlement()` 在轮次边界 await ⇒ 落盘失败/耗时**可被观测与断言**。
    // （原实现 `void ...` 且未登记，而 `mapTerminationToGoalReason('compaction_failed')`
    //   返回 null ⇒ 该次落盘既不被 await 也不并入链，治 N4 的目标在此路径未闭环。）
    deps.setTerminalSettle(deps.settleGoalForTurnNow('compaction_stalled'));
    // 三期 F3-2（2026-09-23 修复计划 §六）：压缩失败**必须联动收尾** —— 置专门相位，
    // 使判别器给出 `compaction_failed`（不再被折叠成 `completed` 后只落一句通用兜底），
    // 用户可见"为何停下"。原实现只 `return false`，收尾文案与压缩无任何关联。
    deps.setPhaseCompactionFailed();
    return false;
  }
  const truncatedWriteTarget =
    kind === 'truncated'
      ? extractTruncatedWriteTarget(result.partialToolCalls)
      : null;
  // N-13（2026-11-06）：推理型截断 = 没有半截工具调用（参数没开始写）+ 推理占绝对多数
  const thinkingRatio = result.thinkingRatio;
  const reasoningTruncated =
    kind === 'truncated' &&
    truncatedWriteTarget === null &&
    typeof thinkingRatio === 'number' &&
    thinkingRatio >= REASONING_TRUNCATED_RATIO;

  // N-11（2026-11-06）：`empty` 允许重试 **2 次**（真机同一任务 3 轮出现 3 次零可见输出，
  // 单次重试后就落兜底）。N-13（2026-11-06）：`truncated` 同为 2 次 —— 真机主形态是截断，
  // 额度 1 时第二段截断会**静默**落兜底。其余类别仍为 1 次，防死循环。
  const maxRetries = kind === 'empty' || kind === 'truncated' ? 2 : 1;
  if (deps.incompleteRetries[kind] >= maxRetries) {
    // N-13（G3）：额度耗尽必须**可见** —— 此前 truncated 走 `return false` 无任何痕迹，
    // 用户只看到通用兜底文案，排查时也看不出"是预算不足还是模型空转"。
    if (kind === 'truncated') {
      deps.setPhaseOutputBudgetExhausted();
      logger.warn('reactToolLoop:truncated_budget_exhausted', {
        sessionId: deps.sessionId,
        retries: { ...deps.incompleteRetries },
        thinkingRatio: thinkingRatio ?? null,
        hasPartialToolCall: (result.partialToolCalls?.length ?? 0) > 0,
        textPreview: text.slice(0, 80),
      });
    }
    return false;
  }

  const instruction =
    kind === 'empty'
      ? deps.incompleteRetries.empty >= 1
        ? EMPTY_OUTPUT_ESCALATED_INSTRUCTION
        : EMPTY_RESPONSE_RETRY_INSTRUCTION
      : kind === 'reasoning'
        ? REASONING_ONLY_RETRY_INSTRUCTION
        : kind === 'planning'
          ? PLANNING_ONLY_RETRY_INSTRUCTION
          : kind === 'malformed'
            ? MALFORMED_TOOL_MARKUP_RETRY_INSTRUCTION
            : truncatedWriteTarget
              ? buildTruncatedWriteInstruction(truncatedWriteTarget)
              : reasoningTruncated
                ? TRUNCATED_REASONING_RETRY_INSTRUCTION
                : TRUNCATED_RESPONSE_RETRY_INSTRUCTION;
  deps.incompleteRetries[kind]++;
  // 截断续接：下一轮 reason 放大输出预算（截断是硬性预算不足，重试需更多额度）
  if (kind === 'truncated') deps.setBoostNextReasonMaxTokens(true);
  // O2-4：回捞轮正文**取代**前一轮已下发正文（前端据此从零重建，与落盘 content 同源）
  deps.setSupersedeNextRoundText(true);
  // 注入重试指令：下一轮 reason 的 LLM 输入会携带（对齐 openclaw 重试语义）
  deps.messages.push({
    role: 'user',
    content: renderFragment(
      createFragment({ kind: 'system', text: instruction })
    ),
    [FRAGMENT_KIND_FIELD]: 'system',
  } as Record<string, unknown>);
  logger.info('reactToolLoop:incomplete_turn_retry', {
    sessionId: deps.sessionId,
    kind,
    retries: { ...deps.incompleteRetries },
    textPreview: text.slice(0, 80),
    // 2026-11-09：内联思考留痕 —— 正文非空但剥离后为空，可区分「模型只思考」与「模型真空转」
    ...(rawText.length > 0 && text.length === 0
      ? { inlineThinkingChars: rawText.length }
      : {}),
    // N-1：截断发生在写文件时，留痕"续接目标"，便于事后确认续写是否落到正确的文件
    ...(truncatedWriteTarget ? { truncatedWriteTarget } : {}),
    // N-13：截断归因 —— 推理占比高且无半截调用 ⇒ 预算被推理耗尽
    ...(thinkingRatio !== undefined ? { thinkingRatio } : {}),
  });
  return true;
}
