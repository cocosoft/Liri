/**
 * ReActLoop — 统一 ReAct (Reasoning-Acting) 循环抽象骨架
 *
 * P1-16: 将 ChatManager.streamMessage()、TAORLoop、LongRunningTaskOrchestrator
 * 三个独立的循环实现抽象为统一骨架，后续所有优化（级联中止/JSON自纠正/max_output）
 * 只需在此骨架中实现一次。
 *
 * 对标：PilotDeck AgentLoop.ts、cc_code QueryEngine、hermes-agent run_agent.py
 *
 * 使用方式：
 *   class MyLoop extends ReActLoop<MyInput, MyContext, MyResult> {
 *     protected async reason(input, ctx): Promise<ReasonResult> { ... }
 *     protected async act(calls, ctx): Promise<ActResult> { ... }
 *     protected shouldContinue(state): boolean { ... }
 *     protected finalize(state): MyResult { ... }
 *   }
 */

import { getLogger } from '@openliri/infra/monitoring/logs/Logger';
import { handleError } from '@openliri/infra/error/handleError';
// P1-3（2026-11-06）：推理错误 ⇒ 用户可读摘要（原文仍进日志/handleError，不丢排查证据）
import { summarizeReasoningError } from './reasoningErrorSummary.js';
// 2026-09-25 §6.8：预期中断判据（常量 / 品牌 / isAbortReason）已**下沉**到 `error/`，
// 以供更低层共用（`handleError` 唯一错误入口、`ai/providers/*` 包装点、`core/exit/ExitRecorder`）。
import {
  SYSTEM_ABORT_REASON,
  SYSTEM_ABORT_BRAND,
  isAbortReason,
} from '@openliri/infra/error/abortReason';
import type { QuestionData } from '@shared/types/chat-stream';
// 2026-10-08（架构治理 P1 · §1.6 红线审计修复）：steering 来源联合的**单一事实源**在
// `session/types/eventPayloads.ts`（service 层）⇒ app 层向下引用合法，不另立第二份联合。
import type { SteeringSource } from '@modules/session/types/eventPayloads';
// LRO-09（2026-10-26）：失败分类的**单一事实源**在 session 工具契约（与 `ToolResult.failureKind` 同源）
import type {
  ToolFailureKind,
  ToolResultImage,
} from '@modules/session/types/tool.js';
import {
  buildRoundSignature,
  fileToolSignatureArgs,
  isRepeatedLoop,
} from './loopGuard.js';

const logger = getLogger('query:reactLoop');

// 2026-12-11：探索预算 / 疲劳 / 产出分类外移到 `./explorationGuard`（守 R04-001 行数）。
// 本文件保留同名再导出（公开面不变：`EXTERNAL_FETCH_TOOLS` / `isExploreCall` 等仍从这里可取）。
import {
  EXTERNAL_FETCH_TOOLS,
  EXPLORE_BUDGET,
  EXPLORE_FATIGUE_RECHECK_ROUNDS,
  LOCAL_EXPLORE_BUDGET,
  LOCAL_EXPLORE_FORCE_BUDGET,
  SUBSTANTIVE_TEXT_MIN_CHARS,
  buildExploreBudgetSteering,
  buildExploreFatigueSteering,
  countCompletedTodos,
  isExploreCall,
  isProductiveCall,
  observeExploreRound,
  resolveFatigueProfile,
  resolveFatigueRecheckRounds,
} from './explorationGuard.js';
// C9（2026-12-12）：冻结画像的类型（`exploreFatigueProfile` 字段）
import type { FatigueProfile } from './explorationGuard.js';
// 2026-12-12：疲劳窗口元素（探索轮样本：是否探索 + 本轮目标键）
import type { ExploreRoundSample } from './explorationGuard.js';
// 2026-12-11：终止原因词表 / 收敛原因闭集（本地取值 + 类型，另见 `Core Types` 段的再导出）
import { isConvergePhase } from './terminationReason.js';
import type { AbortSource, TerminationReason } from './terminationReason.js';
export {
  EXTERNAL_FETCH_TOOLS,
  EXPLORE_FATIGUE_RECHECK_ROUNDS,
  buildExploreTargetKey,
  countCompletedTodos,
  countRepeatedExploreRounds,
  isLocalExploreCall,
  isExploreCall,
  isProductiveCall,
  isExploreFatigue,
  observeExploreRound,
  resolveFatigueProfile,
  resolveFatigueRecheckRounds,
} from './explorationGuard.js';

// 探索预算 / 疲劳常量与产出分类见 `./explorationGuard`（2026-12-11 外移）。

// 探索/产出判定（countCompletedTodos / isLocalExploreCall / isExploreCall /
// isProductiveCall / isExploreFatigue）见 `./explorationGuard`（2026-12-11 外移）。

// ==========================================
// Core Types
// ==========================================

// 2026-12-11：终止原因词表 / 中止来源 / 收敛原因闭集已外移到 `./terminationReason`
//（守 R04-001 行数上限；该文件不反向依赖本文件 ⇒ 无环）。此处**原样再导出**，
// 既有 `from '@modules/query'` / `from '@modules/query/ReActLoop'` 的引用零改动。
export type {
  AbortSource,
  ConvergeReason,
  TerminationReason,
} from './terminationReason.js';
// 2026-12-12：疲劳窗口元素类型（`observeExploreRound` / `isExploreFatigue` 的入参）
export type { ExploreRoundSample } from './explorationGuard.js';
export { isConvergePhase } from './terminationReason.js';

/**
 * 系统侧中止标记（二期 O2-1）。
 *
 * 调用方以 `controller.abort(createSystemAbortReason())` 声明"这是系统侧中止"（如
 * `req.on('close')` 断线、会话删除时的清理性中止），骨架据此把终止原因记为
 * `system_aborted` 而非 `aborted`（＝用户主动放弃）。用**显式标记**而非字符串推断（CS02）。
 *
 * **2026-09-25 §6.8**：`SYSTEM_ABORT_REASON`（标记值/消息锚点）与品牌键已**下沉**到
 * `error/abortReason.ts` —— 因为需要该判据的层（`handleError` / providers / `ExitRecorder`）
 * 都低于本模块。此处 import 后原样 **re-export** ⇒ `@modules/query` 对外出口逐字不变。
 */
export { SYSTEM_ABORT_REASON, isAbortReason };

/**
 * 构造一次系统侧中止的 reason（② 加固，2026-09-25，
 * `.trae/specs/system-abort-reason-hardening.md`）。
 *
 * `abort(createSystemAbortReason())` 后，`signal.reason`（以及外泄为 rejection 的 reason）都是
 * **带真实抛出点栈的 Error** —— 修复前 marker 是裸字符串，外泄时**全链路无栈**（实测 crash dump
 * 的 `stack` 只指向记录器自身），使"谁没 catch"无法定位（见
 * `dev_docs/error_repairs/last-exit-20260925-0154Z.md`）。
 *
 * - `name = 'AbortError'` ⇒ 已被 `isAbortReason()` 判为**预期中断**（无需改该判据）
 * - `message = SYSTEM_ABORT_REASON` ⇒ 所有取 `.message` 的派生文案（provider `AppError`、
 *   `流式读取异常`、`last-exit.json.message`）**逐字不变**
 * - **品牌属性**（`SYSTEM_ABORT_BRAND`，非枚举）⇒ 判定用**显式标记**而非字符串（CS02）
 *
 * **为什么不用"导出类 + 直接继承 Error"的子类写法（与原 spec §3.1 的偏差，如实）**：
 * ① 架构门禁 R01-002（`lint-arch` 以正则扫描"导出类直接继承 Error"，**注释里的示例文本也会命中**）
 *    要求错误类继承 `AppError`；② 但真正继承 `AppError` 会**改变既有行为** —— `OpenAIProvider` 有
 *    `if (error instanceof AppError) throw error;` 分支，abort reason 会被**直接上抛**，
 *    使 `OpenAI stream failed: …（Provider: …）` 文案与 `errorRecovery` 的 errorCategory 判定
 *    一同改变。故改用"普通 `Error` + 品牌属性"：既不触规则，也不改变任何下游语义。
 *
 * ❌ 禁止改成共享单例/常量实例：那会让所有中止的栈都指向模块加载点，**等于没有栈**。
 */
export function createSystemAbortReason(): Error {
  const reason = new Error(SYSTEM_ABORT_REASON);
  reason.name = 'AbortError';
  Object.defineProperty(reason, SYSTEM_ABORT_BRAND, {
    value: true,
    enumerable: false,
  });
  return reason;
}

/**
 * 是否**系统侧**中止（狭义判据，**单一事实源**）。
 *
 * 与 `isAbortReason()`（**广义**：预期中断，含用户主动停止的 AbortError）**严格分工** ——
 * 用户停止同样是 AbortError，若被本判据命中，Goal 会错落 `system_aborted`（把"系统中止"
 * 说成"用户主动放弃"）。
 *
 * 兼容分支（`=== SYSTEM_ABORT_REASON` / `Error.message === 常量`）保留，供仍传字符串常量的
 * 既有调用与跨边界还原场景使用（有意保留，非回退兜底 —— CS03）。
 */
export function isSystemAbortReason(reason: unknown): boolean {
  if (
    typeof reason === 'object' &&
    reason !== null &&
    (reason as { [SYSTEM_ABORT_BRAND]?: boolean })[SYSTEM_ABORT_BRAND] === true
  ) {
    return true;
  }
  if (reason === SYSTEM_ABORT_REASON) return true;
  if (reason instanceof Error && reason.message === SYSTEM_ABORT_REASON) {
    return true;
  }
  return false;
}

// `isAbortReason()`（广义「预期中断」判据，含裸字符串/品牌/AbortError 三形态）已**下沉**到
// `error/abortReason.ts`（2026-09-25 §6.8），本文件 import 后在上面 re-export。

/** 循环状态 */
export interface ReActState {
  iteration: number;
  phase:
    | 'reasoning'
    | 'acting'
    | 'completed'
    | 'aborted'
    | 'error'
    // 二期 O2-1（2026-09-24）：`error` 细分后的 5 个专门相位（各产出点只置自己那一个）
    | 'reasoning_error'
    | 'no_progress'
    | 'exploration_fatigue'
    | 'circuit_breaker'
    // LRO-09 步骤 3（2026-10-26）：环境阻塞 ⇒ 专门相位（与 circuit_breaker 分开计数）
    | 'environment_blocked'
    | 'internal_error'
    // A1（2026-09-05）：达 maxIterations 截断使用专门 phase，避免被消费方当完成
    | 'truncated'
    // K1（2026-09-05）：预算耗尽使用专门 phase——骨架 budget 分支原置 'completed'
    // 会把"预算耗尽终止"误报为正常完成（消费 phase==='completed' 的上层无法区分）。
    | 'budget_exhausted'
    // 二期 F2-2（2026-09-23 修复计划 §六）：会话级总时长上限触发。此前该支不置任何
    // 相位 ⇒ 经 getTerminationReason() 被判为 'completed'（伪装成"正常完成"）。
    | 'timeout'
    // 三期 F3-2（2026-09-23）：上下文压缩失败/停滞 ⇒ 专门相位（收尾可见"为何停下"）。
    | 'compaction_failed'
    // 阶段 A（A1-d）：以 sessions_yield 让出 turn 的收尾相位（既非完成也非截断）
    | 'yielded'
    // 2026-11-06（审批根因簇 P0-2）：工具已提交审批、等待用户批准 ⇒ 本回合收尾，
    // 批准后由 `resumeStream` 重放该 tool_call（既非完成也非失败）。
    | 'awaiting_approval'
    // N-13（2026-11-06）：截断续接额度用尽且预算被推理耗尽 ⇒ 专门相位（收尾可见"为何停下"）
    | 'output_budget_exhausted'
    /**
     * RC-3 / D10（2026-12-07）：终稿已完整，但任务清单仍有未完成项，且一次性收尾提醒
     * 已用过 ⇒ 本回合按「任务未收尾」收口（既非正常完成，也非失败）。
     */
    | 'todo_unfinished'
    /**
     * 2026-12-11（复查项：相位也要分家）：两个较晚加入的收敛原因此前借 `'truncated'`，
     * 使"按相位消费"的下游（诊断/归因/后续守卫）把它们读成"输出被截断"。
     * 原因码此前已由 `forceConvergeReason` 自报，这里补齐相位，让**相位与原因码同源**。
     */
    | 'explore_budget_exhausted'
    | 'read_reexplore';
  pendingToolCalls: ToolCallEntry[];
  lastError?: string;
  /**
   * 二期 O2-1（2026-09-24）：中止来源标记 —— 判别器据此区分 `aborted`（用户主动）
   * 与 `system_aborted`（传输/生命周期中止）。缺省视为 `'user'`（既有语义不变）。
   */
  abortSource?: AbortSource;
  /**
   * 2026-12-10（真机 `session_mxhlesj1a944eadb81`）：本次因**强制收敛**（探索疲劳 /
   * 重复读取等）而停止的原因码。
   *
   * 强制收敛的实现是把 `maxIterations` 收到当前轮 ⇒ 收尾走 `truncated` / `max_turns`；
   * 若不留这个标记，收尾文案会把"收敛"误报成"轮次上限"并显示被改写后的假数字。
   */
  forceConvergeReason?: string;
}

/** 工具调用条目 */
export interface ToolCallEntry {
  id: string;
  name: string;
  input: Record<string, unknown>;
}

/** 推理阶段结果 */
export interface ReasonResult<TContext = unknown> {
  text: string;
  toolCalls: ToolCallEntry[];
  finishReason: 'stop' | 'tool_calls' | 'length' | 'max_tokens' | 'error';
  /**
   * 一期 F1-2（2026-09-23 修复计划）：provider 报出的**原始**结束原因（归一化前）。
   *
   * 背景：`ReActToolLoop.reason()` 曾用「有 tool_calls ⇒ `finishReason='tool_calls'`」
   * 无条件覆盖真实值，而"被 max_tokens 截断且只吐出半个 tool_calls"正是最常见的截断
   * 形态 ⇒ 截断信号被吃掉、下游 `onIncompleteTurn` 的 truncated 分支失效。
   *
   * 现约定：`finishReason` 如实反映 provider 判定（不覆盖）；本字段另存原始值，
   * **信息不销毁**，供观测/排查使用（不参与控制流）。
   */
  rawFinishReason?: string;
  /**
   * N-1（2026-11-06 真机长程任务）：被 `max_tokens` 截断时**参数未写完**的工具调用。
   *
   * 与 `toolCalls` **严格分离**：这里面的 `input` 是半截 JSON（`{_raw, _partial}`），
   * **绝不可执行**；只用于"截断续写归因"（识别正在写哪个文件，把续写目标写进续接指令）。
   */
  partialToolCalls?: ToolCallEntry[];
  /**
   * N-13（2026-11-06）：本轮推理占流式 chunk 的比例（`thinking / (thinking + text)`）。
   *
   * 用于区分两种截断：**预算被推理耗尽**（比例高、`partialToolCalls` 为空）与
   * **工具参数太长**（有半截工具调用）。仅在拿到分片计数时有值，缺省不臆造。
   */
  thinkingRatio?: number;
  usage?: { inputTokens: number; outputTokens: number };
  context?: TContext;
}

/** 执行阶段结果 */
export interface ActResult {
  results: ToolResultEntry[];
  allSucceeded: boolean;
  anyAborted: boolean;
  /**
   * 阶段 A（A1-d）：本轮是否以 `sessions_yield` 让出 turn。
   * 为 true 时骨架不再进入下一轮，直接 finalize（对外会话状态保持 running，
   * 等待子代理结算后由恢复通路开启新 turn；见 .trae/documents/阶段A-恢复通路设计Spec.md）。
   */
  yielded?: boolean;
  /**
   * 2026-11-06（审批根因簇 P0-2）：本轮有工具**已提交审批**、等待用户批准。
   *
   * 为 true 时骨架不再进入下一轮，直接 finalize（phase = `awaiting_approval`）。
   * 理由（真机 `session_mw458fpp3ea32a050e`）：原实现把 `awaiting_approval` 当成普通成功结果，
   * 模型带着"已提交审批"继续跑 —— 单回合 33 分钟 / 200 轮 / 15 张卡在回合内全部过期；
   * 且后续工具的 assistant 消息覆盖了最后一条，审批落地时 `resumeStream` 只看最后一条
   * assistant 消息 ⇒ 无从重放（日志实证「所有工具已完成，无需恢复」）。
   */
  awaitingApproval?: boolean;
}

/** 工具结果条目 */
export interface ToolResultEntry {
  toolCallId: string;
  name: string;
  status: 'success' | 'error' | 'aborted' | 'timeout';
  output?: string;
  error?: string;
  /**
   * 失败分类（LRO-09）：仅 `status === 'error'` 时有意义。
   * 缺省 = 未分类（按「模型无效输出」计）；分类用于把「环境不可自愈的阻塞」
   * 从「模型输出无效」里分出来（见 `.trae/specs/circuit-breaker-classification.md`）。
   */
  failureKind?: ToolFailureKind;
  /** issue #2624：结构化元数据（如探针预算原因）随结果透传供分型判定 */
  metadata?: Record<string, unknown>;
}

/**
 * 单次工具执行的**中间结果**（批处理路径的 `executeTools` 返回元素 + 跳过回填共用）。
 *
 * LRO-D5（2026-10-26）：`failureKind` 必须能从这里一路透传到 `ToolResultEntry`，
 * 否则熔断双预算在 TAOR/LRO 路径永不触发 `environment_blocked`。
 */
export interface RawToolResult {
  toolCallId?: string;
  toolName?: string;
  result?: unknown;
  error?: string;
  failureKind?: ToolFailureKind;
  /** P1-C（2026-12-06）：工具结果结构化标记（如 `deduped` / `searchNoMatch`） */
  metadata?: Record<string, unknown>;
  /** T-11 Phase B1：工具结果图片引用（仅受管文件路径，不内联 base64） */
  images?: ToolResultImage[];
}

/** 中间结果 → `ActResult.results`（`failureKind` 原样透传，未分类不臆造） */
export function toToolResultEntries(
  calls: readonly Pick<ToolCallEntry, 'id' | 'name'>[],
  rawResults: readonly (RawToolResult | undefined)[]
): ToolResultEntry[] {
  return rawResults.map((r, i) => ({
    toolCallId: r?.toolCallId ?? calls[i]?.id ?? '',
    name: calls[i]?.name ?? '',
    // Q5（2026-11-30）：中止（`failureKind='aborted'`）按 `aborted` 状态投影 —— 与
    // `buildExecutedToolResultEntry` 同口径（子代理路径不再把中止当普通失败）。
    status:
      r?.failureKind === 'aborted' ? 'aborted' : r?.error ? 'error' : 'success',
    output: typeof r?.result === 'string' ? r.result : undefined,
    error: r?.error,
    failureKind: r?.failureKind,
    ...(r?.metadata ? { metadata: r.metadata } : {}),
  }));
}

/**
 * 环境层**阻塞**类失败（LRO-09 步骤 3）：重试同一动作不会改变结果，只能由用户/环境侧
 * 处置（放行规则、修审批通道、装依赖）。
 *
 * 为什么不单开模块：`classifyTurn` 的类型与判定都依赖 `ToolResultEntry`，而
 * `lint:state-ratchet` 会把"新文件里出现已登记状态词汇"当作**未报备新增**阻断提交
 * ⇒ 与 `ToolResultEntry` 同文件是最小且可过门禁的落点。
 */
const ENVIRONMENT_BLOCKING_KINDS = new Set<ToolFailureKind>([
  // #2647：safety_blocked / permission_denied 属于可修正的写法/权限门拒绝，
  // 不再按“环境不可用”2 轮硬熔断整轮；仅真正的环境不可用类保留。
  'env_unavailable',
  // P0-2（2026-12-08）：写隔离拒绝（同步/混合轮次里仍属环境阻塞；纯此类由
  // `allExecutedWithOutput` 先判 progress ⇒ 不会被误说成"未执行"）。
  'sandbox_write_denied',
]);

/**
 * 一轮工具执行的分型（**纯判定**，不做计数、不改相位）：
 *
 * - `progress`：至少一个条目**有结论**（成功 / 非 error）⇒ 既有语义（两个计数器清零），
 *   也是"本轮有推进"的唯一判据；
 * - `environment_blocked`：全部失败且**每一种**失败都是环境阻塞类；
 * - `invalid`：全部失败但含未分类 / `tool_error` ⇒ 既有 invalid 预算；
 * - `aborted`（P2-2，2026-10-27）：本轮条目**全部**是外部/系统中止（`aborted` / `timeout`）
 *   ⇒ 既不算进展、也不算失败（中性）。见 `checkCircuitBreaker` 的"不清零"口径；
 * - `awaiting_approval`（2026-10-31，台账 §16）：全部失败且**都**是
 *   `workspace_escape_pending_approval`（越界 + 已提交审批）⇒ 同为中性：用户待办未落地前
 *   模型重试不会有不同结果，计入 invalid 会在批准前烧完 3 轮预算。
 *
 * ⚠️ 判定只看结构化字段 `status` + `failureKind`，**禁止解析 `error` 文本**（CS02）；
 * `status !== 'error'` 的条目即便被误填 `failureKind` 也不得算阻塞（负向对照见用例）。
 */
export function classifyTurn(
  results: readonly Pick<
    ToolResultEntry,
    'status' | 'failureKind' | 'metadata'
  >[]
):
  | 'progress'
  | 'environment_blocked'
  | 'invalid'
  | 'aborted'
  | 'awaiting_approval' {
  // P2-2：中止/超时是**外部因素**，与"模型是否产出有效调用"无关 ⇒ 先摘出来单独判。
  // 原实现把它们当 `progress`（因 `status !== 'error'`）⇒ 一次中止即清零两个预算，
  // 掩盖"本来在连续失败"的事实。
  const decisive = results.filter(
    (r) =>
      r.status !== 'aborted' &&
      r.status !== 'timeout' &&
      // Q5（2026-11-30）：部分路径（子代理 / 事件读回）只有 `failureKind` 能表达中止
      // ⇒ 与 `status='aborted'` 同口径的中性，不得计入 invalid。
      r.failureKind !== 'aborted'
  );
  if (results.length > 0 && decisive.length === 0) return 'aborted';
  const allFailed =
    decisive.length > 0 && decisive.every((r) => r.status === 'error');
  if (!allFailed) return 'progress';
  // P1-1（2026-11-06）：检查/测试类命令的非零退出（tsc / bun test / eslint / git diff --exit-code）
  // 是**有效证据**，不是"模型无效输出"。计入 invalid 会让"按错误修代码"的长任务触发
  // `circuit_breaker`（真机 `session_mw458fpp3ea32a050e` 连续 3 次 tsc 报错即被熔断）。
  // 原地打转由既有 no_progress（轮签名重复）与 maxTurns 兜底，不靠 invalid 计数。
  const allExpectedNonzero = decisive.every(
    (r) => r.failureKind === 'expected_nonzero_exit'
  );
  if (allExpectedNonzero) return 'progress';
  // P0-2（2026-12-08）：`sandbox_write_denied` = 命令**已执行**（有输出），只是部分写入
  // 被沙箱拒绝 ⇒ 与"非零退出"同属**有效结果**，判 progress。
  // 反例（真机 `session_mxene16h360a2fef4b`）：`bun test` 跑了 297KB 输出却因 stderr 含
  // "拒绝访问"被判 environment_blocked ⇒ steering 说"未真正执行，请改道"，丢弃有效证据。
  const allExecutedWithOutput = decisive.every(
    (r) =>
      r.failureKind === 'expected_nonzero_exit' ||
      r.failureKind === 'sandbox_write_denied'
  );
  if (allExecutedWithOutput) return 'progress';
  // 2026-10-31（台账 §16）：全部失败且**都**是「越界 + 已提交审批」⇒ 中性。
  // 用户侧有待办，模型重试不会有不同结果；若计 invalid（3 轮）会在批准前就熔断整轮。
  const allAwaitingApproval = decisive.every(
    (r) => r.failureKind === 'workspace_escape_pending_approval'
  );
  if (allAwaitingApproval) return 'awaiting_approval';
  const allBlocking = decisive.every(
    (r) =>
      r.failureKind !== undefined &&
      ENVIRONMENT_BLOCKING_KINDS.has(r.failureKind) &&
      // issue #2624：探针脚本预算属于循环止损提示，不按环境阻塞熔断整轮
      !(
        r.failureKind === 'safety_blocked' &&
        r.metadata?.['reason'] === 'probe_script_budget'
      )
  );
  return allBlocking ? 'environment_blocked' : 'invalid';
}

/** ReAct 事件流 */
export type ReActEvent =
  | { type: 'reasoning_start' }
  | {
      type: 'reasoning_delta';
      text: string;
      messageId?: string;
      /**
       * O2-4（2026-09-24「会话暴露问题分析与优化方案」§五）：**正文取代**标记。
       *
       * `true` = 本轮文本**取代**此前已下发的正文（续接/重试轮）。后端每轮把
       * `assistantMessage.content` 整体替换为本轮文本，前端此前只会 append ⇒ 前端多出
       * 重复段落且与落盘不同源。本标记让前端同步"从零重建"，使**所见 == 所存**。
       */
      replace?: boolean;
    }
  | { type: 'thinking_delta'; content: string; messageId?: string }
  | { type: 'phase'; phase: string; round: number; description?: string }
  | { type: 'reasoning_end'; result: ReasonResult }
  | { type: 'acting_start'; toolCount: number }
  | {
      type: 'tool_start';
      callId: string;
      name: string;
      input: Record<string, unknown>;
      messageId?: string;
    }
  | { type: 'tool_progress'; callId: string; progress: number }
  | {
      type: 'tool_end';
      callId: string;
      result: ToolResultEntry;
      messageId?: string;
    }
  | { type: 'acting_end'; result: ActResult }
  | { type: 'iteration_end'; iteration: number }
  | { type: 'error'; message: string }
  | { type: 'aborted' }
  // 对标 openworker/agentscope（2026-09-01）：达最大轮次时产出收尾事件（非裸 error）
  | {
      type: 'max_iterations';
      /**
       * 真实配置上限（**不是**收敛时刻的轮次；2026-12-10 路径 A 起不再被改写）。
       */
      maxIterations: number;
      /** 停止时已完成的轮次（收敛时用于文案报数，不是上限）。 */
      iteration?: number;
      /**
       * 2026-12-11：非空 = **强制收敛**（探索疲劳 / 探索预算触顶），而非真·轮次耗尽。
       * 消费侧（`reactEventsToChunks` 等）据此渲染"已按收敛策略收尾"，不得再说"达到上限"。
       */
      forceConvergeReason?: string;
    }
  // v3：交互工具提问（act generator 化后由 ReActToolLoop 产出，穿透 generator 挂起链路）
  | { type: 'question'; questionData: QuestionData }
  | { type: 'question_waiting' }
  // A1 T5（2026-10-05）：挂起提问的 fail-closed 结算 → status chunk，前端**实时**可见（不静默）
  | { type: 'suspension_settled'; content: string }
  // 阶段 A（A1-d）：本轮以 sessions_yield 让出 turn（骨架据此收尾，不再进入下一轮）
  | { type: 'yielded' };

/** 预算控制器最小接口（下沉自 TAORLoop TokenBudget 语义，2026-09-01；子类可选接入） */
export interface BudgetControllerLike {
  /** 是否允许继续执行下一轮 */
  canExecute(): boolean;
  /** 预算耗尽但允许完成当前调用后的优雅最后一调（可选） */
  needsGraceCall?: () => boolean;
}

/**
 * 一条待注入的 steering 条目（2026-10-08，§1.6 红线审计修复）。
 *
 * 为什么不是裸字符串：`[STEERING]` 注入是**模型可见输入**，§1.6 要求"模型可见 ⇔ 已落盘"
 * ⇒ 注入时必须能落一条 `context/steering` 事件，而事件载荷需要 `source`（谁插的）⇒
 * 来源必须**与正文一起**随队列流动，不能在消费点反推。
 */
export interface SteeringEntry {
  /** 注入正文（不含 `[STEERING] ` 前缀） */
  text: string;
  /** 来源（联合定义见 `session/types/eventPayloads.ts`） */
  source: SteeringSource;
}

/** 循环配置 */
export interface ReActLoopConfig {
  maxIterations: number;
  abortSignal?: AbortSignal;
  /** 最大连续 all-invalid 轮数（熔断器），0=禁用 */
  maxConsecutiveInvalidTurns: number;
  /**
   * LRO-09（2026-10-26）：最大连续**环境阻塞**轮数，0=禁用。默认 **2**（比 invalid 的 3 更早收口：
   * 环境问题不是概率事件，第二次已足以确认「不是偶发」）。
   *
   * 与 `maxConsecutiveInvalidTurns` **互不污染**：分型见 `classifyTurn()`。
   */
  maxConsecutiveBlockedTurns: number;
  /**
   * D 项（2026-08-30）：无进展熔断阈值——连续 N 轮"工具名+状态"签名完全相同
   * 视为无进展死循环（实测 skills_list 反复搜索 249 轮），0=禁用
   */
  maxRepeatedRounds?: number;
  /** 可选：初始 steering 消息（每轮 reason 前经 onSteering 注入，下沉自 TAORLoop 2026-09-01） */
  steeringMessages?: string[];
  /**
   * 预算控制器（每轮检查，耗尽优雅收尾）。
   *
   * ⚠️ **不要以为"默认不启用"**（2026-09-26 更正）：该注释原文写"ReActToolLoop 默认不启用，
   * 能力预留"，但**流式路径已由工厂默认注入** —— `createAgentLoop()` 会对 `mode:'stream'`
   * 注入 `createStreamBudget(model)`（`chat/createAgentLoop.ts:115-124`），只有**调用方显式传
   * `config.budget`** 时才让位。因此本分支在**生产 chat 路径上是活的**，且是"本轮 token 预算
   * 上限，工具链提前终止"那句话的**唯一来源**（本文件 `:719-733`）。
   */
  budget?: BudgetControllerLike;
  /**
   * 可选：会话标识 —— **仅用于日志可诊断性**（不影响任何判定）。
   *
   * 2026-09-26 补：`reActLoop:budget_exhausted` / `budget_grace_call` 此前**不带 `sessionId`**
   * （同级日志都带），排查"某会话为何被提前终止"时无法把日志对到会话上 ⇒ 由子类传入。
   */
  sessionId?: string;
}

/**
 * 连续 all-invalid 轮数默认阈值。
 *
 * P2-1（2026-10-27）：主循环与**子代理**共用同一阈值（`SubAgentEngine` 直接引用本常量），
 * 避免两处各写一个字面量而漂移。
 */
export const DEFAULT_MAX_CONSECUTIVE_INVALID_TURNS = 3;

/** 连续环境阻塞轮数默认阈值（同上，与 invalid 双预算互不污染） */
export const DEFAULT_MAX_CONSECUTIVE_BLOCKED_TURNS = 2;

const DEFAULT_CONFIG: ReActLoopConfig = {
  maxIterations: 30,
  maxConsecutiveInvalidTurns: DEFAULT_MAX_CONSECUTIVE_INVALID_TURNS,
  maxConsecutiveBlockedTurns: DEFAULT_MAX_CONSECUTIVE_BLOCKED_TURNS,
  maxRepeatedRounds: 3,
};

// ==========================================
// Abstract Base Class
// ==========================================

export abstract class ReActLoop<
  TInput = unknown,
  TContext = unknown,
  TResult = unknown,
> {
  protected config: ReActLoopConfig;
  /** 骨架自有中止控制器（D6）：abort() 直接中止它；config.abortSignal 引用其
   *  signal（L278）供外部监听。命名带 _ 前缀避免与 TAORLoop 自带的 private
   *  abortController 字段冲突。 */
  private _abortController: AbortController;
  /**
   * 构造期外部信号（仅作联动；可为空）。
   * 2026-12-11：`resetRunState()` 重建内部控制器时要据此判断"外部是否早已中止"。
   */
  private readonly _externalAbortSignal?: AbortSignal;
  protected state: ReActState;
  protected consecutiveInvalidTurns = 0;
  /** 2026-12-10：上一轮 `todo_write` 中 completed 条目数（弱产出信号基线） */
  protected lastTodoCompletedCount = 0;
  /** LRO-09 步骤 3：连续「环境阻塞」轮数（与 `consecutiveInvalidTurns` 双预算、互不污染） */
  protected consecutiveBlockedTurns = 0;
  /**
   * INV-EC-A5（S3/A5，2026-11-30）：本轮「环境阻塞连击」是否已注入过**纠偏 steering**。
   *
   * 同一连击只注入一次（`progress` 清零连击时一并复位）；语义见 `_buildEnvironmentCorrection`。
   */
  protected environmentSteeringQueued = false;

  /**
   * N-42（2026-09-20）：外部已产生的工具调用 ⇒ 作为**首轮 ACT** 执行（消费一次即清空）。
   * 见 `seedPendingToolCalls()`。
   */
  private seededToolCalls: ToolCallEntry[] | null = null;

  /** D 项（2026-08-30）：无进展熔断——最近 N 轮工具+状态签名窗口 */
  private recentRoundSignatures: string[] = [];
  /** P7（2026-09-01）：跨轮"已完成工作"摘要——组合任务熔断时，已完成子任务
   *  （如知识库保存）的结果必须呈现给用户，不能随熔断一起丢失。由子类
   *  （ReActToolLoop）在工具结果处理时填充，基类熔断提示时读取。 */
  protected completedWork: string[] = [];
  /** P10（2026-09-01）：外部获取卡住时是否已给过"求助机会"（steering 注入
   *  ask_user_question 指引）。只给 1 次，防止无限循环。 */
  protected externalHelpRequested = false;
  /**
   * P2-3 配套（2026-09-22）：本轮已注入"同工具同参数重复调用"的**软纠偏**指令。
   * 由子类 `ReActToolLoop._injectRepeatCallCorrection` 在注入置位。
   *
   * 修复的缺陷：软纠偏与硬熔断**在同一轮同时判定**，硬熔断抢先收尾 —— 实测
   * `chat-export-1790038432335.md`（2026-09-21T23:23:37Z）中纠偏注入于 `.271`，
   * 108ms 后 `no_progress_loop` 即熔断于 `.379` ⇒ 模型**从未有机会**看到纠偏指令，
   * 软纠偏形同虚设，用户只收到空正文 + "工具循环无实质进展，任务已结束。"。
   */
  protected repeatCorrectionPending = false;
  /** P2-3 配套：本条消息是否已为软纠偏让路过 1 次（防止无限让路） */
  protected repeatCorrectionDeferred = false;
  /** P14（2026-09-01）：探索预算——累计探索类工具调用数（跨轮） */
  protected exploreCalls = 0;
  /** 2026-12-07：外部抓取（web/skill/tool_search）与本地检索（file_read/grep/glob/只读 shell）分开计数 */
  protected externalExploreCalls = 0;
  protected localExploreCalls = 0;
  /** 2026-12-07：已请求强制收敛（限制剩余轮次 ⇒ 走 `onMaxIterations` 的文字总结） */
  protected forceConvergeRequested = false;
  /**
   * 2026-12-11（复查项 F）：**同轮多个守卫命中**时被"先到先得"压制的其它收敛原因。
   *
   * 收敛仍只生效一次（首因决定相位与停止时机），但被丢弃的原因**不得静默消失**——
   * 收尾的 `metadata.concurrentReasons` 会并列上报，否则复盘只看到"收敛"却查不到
   * "另一个守卫也命中了"（与 `no_progress` 那次"读侧吞归因"同构，这次是写侧）。
   */
  protected supersededConvergeReasons: string[] = [];
  /**
   * P14（2026-09-01）：探索疲劳窗口 —— 最近若干轮的探索样本（是否探索 + 本轮目标键）。
   * C9（2026-12-12）：按物理上限（`EXPLORE_FATIGUE_WINDOW_MAX`）保留，判定只看尾部
   * `profile.window` 条（画像随探索构成变化，见 `resolveFatigueProfile`）。
   * 2026-12-12：元素由 `boolean` 升级为 `ExploreRoundSample` —— 疲劳只数**重复**轮
   *（目标已在窗口内出现过），读新文件/新行段属信息增量（见 `EXPLORE_REPEAT_ROUND_RATIO`）。
   */
  protected exploreRecentWindow: ExploreRoundSample[] = [];
  /** P14（2026-09-01）：探索预算提示是否已触发（只提示 1 次） */
  protected exploreBudgetPrompted = false;
  /** P14（2026-09-01）：探索疲劳软提示是否已触发（提示后仍疲劳 → 硬熔断） */
  protected exploreFatiguePrompted = false;
  /**
   * 2026-12-11：探索疲劳**软提示后的复核轮数**（≥ `EXPLORE_FATIGUE_RECHECK_ROUNDS` ⇒ 收敛）。
   *
   * 取代旧口径"提示时清空窗口、再积满 12 轮"（≈第 24 轮才停）。期间只要本轮有落盘产出、
   * 实质结论或不再探索，计数归零（说明模型确实在按提示收手）。
   */
  protected exploreFatigueRecheck = 0;
  /**
   * 软提示时**冻结**的复核轮数（`resolveFatigueRecheckRounds`：外部抓取占探索调用过半 ⇒ 3，
   * 否则 4）。冻结而非每轮重算：复核期间探索构成会变，中途改上限会让"还剩几轮"不可解释。
   */
  protected exploreFatigueRecheckLimit: number = EXPLORE_FATIGUE_RECHECK_ROUNDS;
  /**
   * C9（2026-12-12 自检补口）：软提示时**冻结**的疲劳画像（窗口 / 占比）。
   *
   * 与 `exploreFatigueRecheckLimit` 同一条理由、同一时机冻结：画像按 run 累计计数每轮重算，
   * 若中途从 12/8 切到 20/14（先外部抓取、后本地取证），`isExploreFatigue` 的
   * "窗口长度 ≥ window" 会因总轮次不足 20 而恒假 ⇒ 已发提示的强制收敛被无限延后，
   * 突破提示文案"最多再给 N 轮"的承诺（提示只发一次、不可重发）。
   * 冻结后复核阶段沿用提示当时的尺子，`recheck` 的"第 N 轮"语义才成立。
   */
  protected exploreFatigueProfile: FatigueProfile | null = null;
  /**
   * steering 队列（下沉自 TAORLoop 2026-09-01：骨架统一管理，每轮 reason 前经 onSteering 注入）
   *
   * 2026-10-08（§1.6 红线审计修复）：元素由裸字符串升级为 `SteeringEntry` —— 携带 `source`
   * 以便注入时落 `context/steering` 事件（此前只落 logger ⇒ 模型可见输入无法从事件重建）。
   */
  protected steeringQueue: SteeringEntry[] = [];

  /**
   * 2026-12-25：持久化输入队列在 step 边界消费（默认无队列；子类接入事件读取后覆盖）。
   */
  protected async collectDurableSteering(): Promise<SteeringEntry[]> {
    return [];
  }

  /**
   * run 级状态复位（A2/A3，2026-09-04）
   *
   * 上一条消息的"无进展/疲劳/探索"计数与签名窗口若不清除会污染下一条消息
   * （reset() 原只清 turnCount/stopped 等）。reset 由宿主在每次 run 前调用。
   * 不做第二套 StopHook 执行器——守卫清理直接放进 reset() 的确定路径。
   */
  protected resetRunState(): void {
    // 2026-12-11（会话 `session_mxhtsz9ea02caf5fca`）：`state` 是 run 级状态，必须与上面
    // 这些计数器一起归零。此前只清了守卫计数器，`iteration` / `phase` / `lastError` 仍沿用
    // 上一条消息的终态 ⇒ 复用实例（TAOR 按会话缓存、batch 复用）第二次 run 从上次的轮次
    // 起步，`iteration >= maxIterations` 直接成立 ⇒ **零轮收尾**，且日志显示"轮次耗尽"。
    this.state.iteration = 0;
    this.state.phase = 'reasoning';
    this.state.pendingToolCalls = [];
    this.state.lastError = undefined;
    // 2026-12-11（复查 R2，最严重）：**中止控制器必须随 run 重建**。
    // `config.abortSignal` 在构造期恒指向本控制器（:891），而 `abort()` 直接中止它 ⇒
    // 复用实例（TAOR 按会话缓存、batch 复用）一旦被中止过，之后每次 run 都在循环顶部
    // 命中 `config.abortSignal.aborted` ⇒ **零轮收尾**，且归因永远是上一次的中止。
    // 外部信号仍联动：构造期注册的监听回调读的是 `this._abortController` 当前值，
    // 重建后自动指向新控制器（无需重新注册）；若外部信号在本次 run 前就已中止，
    // 重建后立刻恢复中止态，并保留构造期写入的归因（system / user）。
    this._abortController = new AbortController();
    this.config.abortSignal = this._abortController.signal;
    if (this._externalAbortSignal?.aborted) {
      this._abortController.abort();
    } else {
      // 2026-12-11：中止来源同样是 run 级状态（上一段系统中止会污染下一次用户停止的归因）
      this.state.abortSource = undefined;
    }
    // 2026-12-11：预置工具调用（审批批准后的重放种子）属一次性 run 级状态——
    // 上一段未消费就中止时，复用实例会把**旧调用的参数**带进下一次 run 直接执行。
    this.seededToolCalls = null;
    this.recentRoundSignatures = [];
    this.externalHelpRequested = false;
    this.repeatCorrectionPending = false;
    this.repeatCorrectionDeferred = false;
    this.exploreCalls = 0;
    this.externalExploreCalls = 0;
    this.localExploreCalls = 0;
    this.forceConvergeRequested = false;
    // 2026-12-11（复查项 F）：并列归因同属 run 级状态
    this.supersededConvergeReasons = [];
    // 2026-12-10：收敛归因属 run 级状态，下一轮不得继承
    this.state.forceConvergeReason = undefined;
    this.lastTodoCompletedCount = 0;
    this.exploreRecentWindow = [];
    this.exploreBudgetPrompted = false;
    this.exploreFatiguePrompted = false;
    // 2026-12-11：软提示后的复核轮数同属 run 级
    this.exploreFatigueRecheck = 0;
    this.exploreFatigueRecheckLimit = EXPLORE_FATIGUE_RECHECK_ROUNDS;
    // C9（2026-12-12）：冻结画像同属 run 级（上一段冻结的尺子不得带进下一次 run）
    this.exploreFatigueProfile = null;
    this.consecutiveInvalidTurns = 0;
    this.consecutiveBlockedTurns = 0;
    this.environmentSteeringQueued = false;
    this.completedWork = [];
    this.steeringQueue = [];
  }

  /**
   * 2026-12-07（会话 `session_mxd9pwvi7a66313739`）：**强制收敛**。
   *
   * 背景：循环守卫（重读 / 探索预算 / 探索疲劳）此前只注入一次 steering，模型可以继续
   * 调用数百轮，直到上下文 128k → 压缩 no_effect → 工具结果被清空 → 重读的死循环。
   *
   * 口径（2026-12-10 收敛归因修正，真机 `session_mxhlesj1a944eadb81`）：
   * **不再改写 `maxIterations`**（旧实现把上限收到当前轮 ⇒ 收尾把"收敛"误报成"轮次耗尽"，
   * 并污染任何把 `config.maxIterations` 当用户配置读的下游）。改为置独立标记
   * `forceConvergeRequested` + `state.forceConvergeReason`，由循环顶部判定：
   * 命中后执行 `onMaxIterations()`（不带 tools 的文字总结）再收尾。
   *
   * 幂等：同一 run 只生效一次（后续调用直接返回）。
   */
  protected requestForceConverge(reason: string): void {
    if (this.forceConvergeRequested) {
      // 2026-12-11：先到先得不变，但**不再静默吞掉后来的归因**——多个守卫同轮命中时，
      // 被丢弃的那个原因必须留痕（日志 + 收尾并列上报），否则复盘只能看到"收敛"却查不到
      // "为什么收敛"。
      const kept = this.state.forceConvergeReason;
      if (kept !== reason) {
        if (!this.supersededConvergeReasons.includes(reason)) {
          this.supersededConvergeReasons.push(reason);
        }
        logger.warn('reActLoop:force_converge_superseded', {
          sessionId: this.config.sessionId,
          keptReason: kept,
          droppedReason: reason,
          iteration: this.state.iteration,
        });
      }
      return;
    }
    this.forceConvergeRequested = true;
    // 结构化归因：收尾相位 / 文案据此区分"收敛"与"真·轮次耗尽"（路径 A）
    this.state.forceConvergeReason = reason;
    logger.warn('reActLoop:force_converge', {
      sessionId: this.config.sessionId,
      reason,
      iteration: this.state.iteration,
      maxIterations: this.config.maxIterations,
    });
  }
  /** 强制收敛原因（未收敛 ⇒ undefined）。供子类收尾文案/归因使用。 */
  protected getForceConvergeReason(): string | undefined {
    return this.state.forceConvergeReason;
  }
  /** 被首因压制、但同轮确实命中的其它收敛原因（供收尾 `concurrentReasons` 并列上报）。 */
  protected getSupersededConvergeReasons(): string[] {
    return this.supersededConvergeReasons;
  }

  constructor(config?: Partial<ReActLoopConfig>) {
    this.config = { ...DEFAULT_CONFIG, ...config };
    // D6（2026-09-17）：骨架自带中止控制器——外部传入的 abortSignal 仅作联动监听，
    // config.abortSignal 恒指向本控制器（对齐 SubAgentEngine 外部信号→内部控制器模式）
    this._abortController = new AbortController();
    // 二期 O2-1（2026-09-24）：state 提前建好——外部信号的中止来源标记需要写进 state
    this.state = { iteration: 0, phase: 'reasoning', pendingToolCalls: [] };
    const externalSignal = config?.abortSignal;
    this._externalAbortSignal = externalSignal;
    if (externalSignal) {
      // 中止来源**在回调内读取** `reason`（构造期读会漏掉"稍后带 reason 中止"的情形）
      const markAbortSource = (): void => {
        this.state.abortSource = isSystemAbortReason(externalSignal.reason)
          ? 'system'
          : 'user';
      };
      if (externalSignal.aborted) {
        markAbortSource();
        this._abortController.abort();
      } else {
        externalSignal.addEventListener(
          'abort',
          () => {
            markAbortSource();
            this._abortController.abort();
          },
          { once: true }
        );
      }
    }
    this.config.abortSignal = this._abortController.signal;
    this.steeringQueue = config?.steeringMessages
      ? config.steeringMessages.map((text) => ({
          text,
          source: 'other' as const,
        }))
      : [];
  }

  /** 运行时注入 steering 消息（下一轮 reason 前经 onSteering 生效） */
  queueSteering(message: string, source: SteeringSource = 'other'): void {
    this.steeringQueue.push({ text: message, source });
  }

  /**
   * N-42（2026-09-20）：以「外部已产生的工具调用」作为**首轮 ACT**（跳过首轮 REASON）。
   *
   * 用途：非流式路径（`ChatOrchestrator.sendMessage` → `invokeLlm`）的首个响应就含
   * `tool_calls` 时，此前只把该 assistant 消息补进 `ctx.apiMessages` 就委托本循环——
   * 但骨架**只有 REASON→ACT 单一入口**，首轮仍会调 LLM：于是把"带未答 tool_call 的历史"
   * 发给模型，`MessageProjector` 为防 provider 400 会为它注入 `[result truncated]` 占位
   * ⇒ 模型据**伪结果**直接作答 ⇒ `turns:1 completed`、**工具从未执行**
   * （各渠道"只回一次 + 动作不执行"的根因；`sessions_yield` 亦因此从不登记 ⇒ 台账 N-42）。
   *
   * 语义：命中后本轮直接进入 ACT（工具在 `act()` 内真正执行，含 yield 登记/短路与
   * 工具结果回填），之后照常进入下一轮 REASON。
   */
  seedPendingToolCalls(toolCalls: ToolCallEntry[]): void {
    this.seededToolCalls = toolCalls.length > 0 ? [...toolCalls] : null;
  }

  // ==========================================
  // Abstract methods — 子类必须实现
  // ==========================================

  /**
   * 推理阶段（generator）：调用 LLM，即时产出事件（reasoning_delta/thinking_delta/phase），
   * return 值携带文本 + tool_calls。方案 A（M4，2026-08-13）：async → generator 化，
   * 使 reason 内流式 LLM 文本可逐 chunk 增量输出（旧类 P0-C 语义恢复）。
   */
  protected abstract reason(
    input: TInput,
    context?: TContext
  ): AsyncGenerator<ReActEvent, ReasonResult<TContext>>;

  /** 执行阶段（generator）：执行工具调用列表，交互工具可产出 question/question_waiting 事件，
   *  return 值携带各工具结果。与 reason 的 generator 化对称（M4，v3 扩展 act）。 */
  protected abstract act(
    calls: ToolCallEntry[],
    context?: TContext
  ): AsyncGenerator<ReActEvent, ActResult>;

  /** 判断循环是否应该继续 */
  protected abstract shouldContinue(
    input: TInput,
    result: ReasonResult<TContext>
  ): boolean;

  /** 最终化结果（循环结束时调用） */
  protected abstract finalize(state: ReActState, context?: TContext): TResult;

  // ==========================================
  // Hooks — 子类可覆写
  // ==========================================

  /** 压缩检查 Hook（每轮 reasoning 前） */
  protected async beforeReasoning(
    _input: TInput,
    _context?: TContext
  ): Promise<void> {
    // default: no-op
  }

  /** 达最大轮次 Hook（maxIterations 分支 yield 收尾事件后调用，finalize 前）。
   *  对标 hermes（2026-09-01）：子类可在此做一次"不带 tools 的总结请求"生成收尾总结，
   *  失败不应阻塞（回退为 finalize 的默认提示）。 */
  protected async onMaxIterations(): Promise<void> {
    // default: no-op
  }

  /**
   * 2026-12-10：`onMaxIterations()` 生成的收尾总结（子类覆写）。
   *
   * 2026-12-11：骨架**不再自写收尾散文**——`exploration_fatigue` /
   * `explore_budget_exhausted` 的正文由 app 侧 `terminationOutput` +
   * `forcedConvergeNotice` 单一来源生成（消费本钩子拿到的总结），避免同一句话两处实现。
   */
  protected getMaxIterationsSummary(): string | undefined {
    return undefined;
  }

  /**
   * 预算耗尽 Hook（Budget Suspend Resume，Task 5）。
   *
   * 两处耗尽分支（loop-local `config.budget` = 上下文窗口预算；G-1 = 进程级日预算）在
   * 置 `budget_exhausted` 相位后、`finalize` 之前 `await` 调用，供子类落“挂起”标记。
   * 默认空实现 ⇒ 未接入的子类零行为变更。
   *
   * @param kind `'loop'` = 上下文窗口预算耗尽；`'daily'` = 日预算耗尽（可挂起续跑场景）。
   */
  protected async onBudgetExhausted(_kind: 'loop' | 'daily'): Promise<void> {
    // default: no-op
  }

  // ── A2（2026-09-05）：终止原因单一判别（finalize/getTerminationTip/收尾共用）──

  /** 子类判定循环检测终止（TAOR loopDetector / ReActToolLoop loopState.loopDetected） */
  protected isLoopDetectedReason(): boolean {
    return false;
  }

  /** 子类判定预算耗尽终止（TAOR tokenBudget） */
  protected isBudgetExhaustedReason(): boolean {
    return false;
  }

  /** 终止原因访问器：骨架统一判别截断/中止/错误，循环检测与预算由子类钩子补充 */
  getTerminationReason(): TerminationReason {
    if (this.config.abortSignal?.aborted || this.state.phase === 'aborted') {
      // 二期 O2-1（2026-09-24）：按**来源标记**区分"用户主动放弃"与"系统中止"——
      // 标记缺省为 `'user'`（既有语义不变），不做任何字符串推断（CS02）。
      return this.state.abortSource === 'system' ? 'system_aborted' : 'aborted';
    }
    if (this.state.phase === 'error') return 'error';
    // 二期 O2-1：`error` 细分后的 5 个专门相位。必须**先于 max_turns** 判别——它们都是
    // "已决定不再继续"的终态原因，排在 max_turns 之后会被"恰好同时到上限"整体遮蔽。
    if (this.state.phase === 'reasoning_error') return 'reasoning_error';
    if (this.state.phase === 'no_progress') return 'no_progress';
    if (this.state.phase === 'exploration_fatigue')
      return 'exploration_fatigue';
    // 2026-12-11（复查项）：相位与原因码同源 —— 另两个收敛码也有专门相位，不再借 truncated
    if (this.state.phase === 'explore_budget_exhausted')
      return 'explore_budget_exhausted';
    if (this.state.phase === 'read_reexplore') return 'read_reexplore';
    if (this.state.phase === 'circuit_breaker') return 'circuit_breaker';
    // LRO-09 步骤 3：环境阻塞独立原因码（必须与 circuit_breaker 同位置判别——
    // 都是"已决定不再继续"的终态，排在 max_turns 之后会被"恰好同时到上限"遮蔽）
    if (this.state.phase === 'environment_blocked')
      return 'environment_blocked';
    if (this.state.phase === 'internal_error') return 'internal_error';
    // K1 复查收口（2026-09-05）：预算耗尽 phase 显式判别——必须先于 max_turns/
    // truncated，否则纯骨架直连 + config.budget 时（迭代也达上限）会被 max_turns
    // 遮蔽；且不依赖子类 isBudgetExhaustedReason 钩子（默认 false 会漏判）。
    if (this.state.phase === 'budget_exhausted') return 'budget_exhausted';
    // 二期 F2-2（2026-09-23）：超时**必须**在 completed 之前判别——否则经本判别器
    // 会被折叠为 'completed'（比"伪装完成"更彻底：连 phase 都不再是证据）。
    if (this.state.phase === 'timeout') return 'timeout';
    // 三期 F3-2（2026-09-23）：压缩失败同理——必须在 completed 之前判别。
    if (this.state.phase === 'compaction_failed') return 'compaction_failed';
    // 2026-11-06（审批根因簇 P0-2）：等待审批收尾必须在 max_turns 之前判别——
    // 否则"恰好同时到轮次上限"会把审批语义整体遮蔽成 max_turns。
    if (this.state.phase === 'awaiting_approval') return 'awaiting_approval';
    // N-13（2026-11-06）：输出预算被推理耗尽（截断续接额度已用尽）——必须早于下面的
    // truncated/max_turns 折叠，否则会被 `phase==='truncated'` 误报成"到轮次上限"。
    if (this.state.phase === 'output_budget_exhausted')
      return 'output_budget_exhausted';
    // 2026-12-11：让出 turn 也必须在 `truncated`/`max_turns` 之前判别——否则 `phase='yielded'`
    // 会被折叠成 `completed`（turn/end 与 loop_runs 把"暂停可续"记成成功）。
    if (this.state.phase === 'yielded') return 'yielded';
    // 2026-12-11：强制收敛的**真实原因码**——必须早于 `truncated`/`max_turns` 折叠，否则
    // UI 提示、事件、日志、聚合桶会把"收敛"整体记成"轮次耗尽"（本会话暴露的 ①②③）。
    // 三个码只由 `requestForceConverge()` 写入，属 run 级状态。
    //
    // 2026-12-11（复查 R3）：这个兜底**只在相位尚未落任何终态时**生效。收敛相位已由上方的
    // 三个 `phase ===` 分支覆盖；若本段其实以别的原因结束（`completed` / error 族 / 中止 /
    // 截断——例如收敛请求已发出、但同轮又命中更具体的收尾路径），此处**不得**把结论改写成
    // "收敛"，否则会出现"正常完成的回合被记成收敛"的反向说假话。
    const convergeReason = this.state.forceConvergeReason;
    if (
      isConvergePhase(convergeReason) &&
      (this.state.phase === 'reasoning' || this.state.phase === 'acting')
    ) {
      return convergeReason;
    }
    if (
      this.state.phase === 'truncated' ||
      this.state.iteration >= this.config.maxIterations
    ) {
      return 'max_turns';
    }
    if (this.isLoopDetectedReason()) return 'loop_detected';
    if (this.isBudgetExhaustedReason()) return 'budget_exhausted';
    // RC-3 / D10（2026-12-07）：任务未收尾——必须**晚于** max_turns/loop/budget 判别：
    // 那些是更具体的终止原因（触顶时用户更需要「/goal start」建议，而不是"任务未收尾"）。
    if (this.state.phase === 'todo_unfinished') return 'todo_unfinished';
    return 'completed';
  }

  /** 回合质量检测 Hook（对标 openclaw 2026-09-01）：shouldContinue=false 且输出可疑
   *  （空回复/只思考无答案/只计划不行动）时，子类注入重试指令并返回 true 让骨架 continue；
   *  返回 false 则正常收尾。重试上限由子类维护，防死循环。 */
  protected async onIncompleteTurn(
    _result: ReasonResult<TContext>,
    _context?: TContext
  ): Promise<boolean> {
    return false; // default: 不重试
  }

  /**
   * **终稿校验 Hook**（P1-1②，2026-09-28）：在 `onIncompleteTurn` **之后**、`finalize` 之前调用
   * （仅当本轮无 tool_calls）。子类校验终稿内容，不合格则注入修正指令并返回 `true`
   * ⇒ 骨架 `continue` 再给一轮（**真本轮内自纠**，区别于收尾后的下轮 steering）。
   *
   * 与 `onIncompleteTurn` 的分工（两者都是"重试一次"，但判据不同）：
   * - 前者判**完整性**（空回复/只思考/只计划/被截断）——输出"没交付"；
   * - 本钩子判**合法性**（内容在，但不合规）——输出"交付了坏东西"。
   *
   * 重试上限由子类维护，防死循环。
   */
  protected async onFinalOutputValidation(
    _result: ReasonResult<TContext>,
    _context?: TContext
  ): Promise<boolean> {
    return false; // default: 不校验
  }

  /**
   * steering 注入 Hook（下沉自 TAORLoop 2026-09-01）：骨架每轮 reason 前调用，
   * 子类把 `[STEERING]` 消息加入自己的对话上下文（`ReActToolLoop` 实现为 `loopState.messages`）。
   *
   * ⚠️ §1.6 红线：**实现方必须先把每条 entry 落成 `context/steering` 事件，再注入消息**
   * （模型可见 ⇔ 已落盘）。默认 no-op —— 不注入任何内容 ⇒ 无需落盘。
   */
  protected async onSteering(_entries: SteeringEntry[]): Promise<void> {
    // default: no-op
  }

  /** 错误恢复 Hook（模型错误时） */
  protected async onReasoningError(
    _error: unknown,
    _input: TInput,
    _context?: TContext
  ): Promise<ReasonResult<TContext> | null> {
    return null; // default: propagate error
  }

  /** 工具执行错误 Hook */
  protected async onToolError(
    _error: unknown,
    _toolCall: ToolCallEntry,
    _context?: TContext
  ): Promise<void> {
    // default: no-op
  }

  /**
   * 当前工具轮归属消息 id Hook（G12，2026-08-23）
   *
   * 子类（ReActToolLoop）覆写返回工具轮预分配的 assistant 消息 id，
   * 骨架产出的 tool_start/tool_end 事件据此携带 messageId，
   * reactEventsToChunks 转换层透传到 SSE chunk，前端据此把工具轮块挂到正确消息。
   * 默认 undefined（骨架层无此语义）。
   */
  protected getCurrentMessageId(): string | undefined {
    return undefined;
  }

  // ==========================================
  // Circuit Breaker
  // ==========================================

  /**
   * 轮级熔断判定（LRO-09 步骤 3：**双预算**）。
   *
   * 返回本轮触发的预算；`null` = 不终止。分型规则见 `classifyTurn()`：
   * - `progress`（非全部失败）⇒ 两个计数器**都清零**（既有 invalid 语义不变）；
   * - `environment_blocked`（全部失败且全为环境阻塞类）⇒ `consecutiveBlockedTurns++`，
   *   `consecutiveInvalidTurns` **保持不清零**（避免掩盖上一轮模型错误）；
   * - `invalid`（全部失败但含未分类 / tool_error）⇒ 既有 `consecutiveInvalidTurns++`；
   * - `awaiting_approval` / `aborted`（中性）⇒ **两个计数器都不动**（既不计数也不清零）。
   */
  private checkCircuitBreaker(
    result: ActResult
  ): 'invalid' | 'environment_blocked' | null {
    const outcome = classifyTurn(result.results);
    if (outcome === 'progress') {
      this.consecutiveInvalidTurns = 0;
      this.consecutiveBlockedTurns = 0;
      // 连击已结束 ⇒ 纠偏额度复位（下一次阻塞连击可再获得一次改道机会）
      this.environmentSteeringQueued = false;
      return null;
    }
    // P2-2（2026-10-27）：本轮全是外部/系统中止 ⇒ **既不计失败、也不清零**。
    // 清零会掩盖"之前已连续失败"，导致"中止 → 再失败 → 再中止"永远攒不满预算。
    if (outcome === 'aborted') {
      logger.info('reActLoop:turn_neutral_aborted', {
        iteration: this.state.iteration,
        consecutiveInvalidTurns: this.consecutiveInvalidTurns,
        consecutiveBlockedTurns: this.consecutiveBlockedTurns,
        statuses: result.results.map((r) => r.status),
      });
      return null;
    }
    // 2026-10-31（台账 §16）：「越界 + 已提交审批」⇒ 中性（同 aborted：不清零、不计数）。
    // 用户待办未落地前，模型重试必然同样失败；计 invalid 会在批准前烧完 3 轮预算。
    if (outcome === 'awaiting_approval') {
      logger.info('reActLoop:turn_neutral_awaiting_approval', {
        sessionId: this.config.sessionId,
        iteration: this.state.iteration,
        consecutiveInvalidTurns: this.consecutiveInvalidTurns,
        consecutiveBlockedTurns: this.consecutiveBlockedTurns,
        toolCount: result.results.length,
      });
      return null;
    }
    if (outcome === 'environment_blocked') {
      if (this.config.maxConsecutiveBlockedTurns <= 0) return null;
      this.consecutiveBlockedTurns++;
      const blockedTools = result.results.map((r) => ({
        name: r.name,
        kind: r.failureKind,
        error: (r.error ?? r.output ?? '').slice(0, 200),
      }));
      logger.warn(
        'reActLoop:turn_blocked (consecutive environment-blocked turn)',
        {
          // B0-1（2026-10-30）：与 `environment_blocked triggered` 对齐带 sessionId ——
          // 否则熔断日志无法按会话归因（真机 72h 内 35 次 turn_blocked 全部统计不到会话）。
          sessionId: this.config.sessionId,
          iteration: this.state.iteration,
          consecutiveBlockedTurns: this.consecutiveBlockedTurns,
          maxConsecutiveBlockedTurns: this.config.maxConsecutiveBlockedTurns,
          blockedToolCount: result.results.length,
          blockedTools,
        }
      );
      // INV-EC-A5（2026-11-30）：**先纠偏、后收尾**。
      // 修复前：连续阻塞的第 1 轮只是计数，第 2 轮直接以「整轮失败 + 请用户重发」收口，
      // 模型从未收到「为什么被拦、该怎么改」的可执行指令（真机 35 次 turn_blocked）。
      // 现在：未达上限前先注入一次 steering（`source='orchestrator'` ⇒ 走既有
      // `context/steering` 红线落盘），把失败分类与改道方向交给模型，下一轮 reason 生效。
      if (
        this.consecutiveBlockedTurns < this.config.maxConsecutiveBlockedTurns &&
        !this.environmentSteeringQueued
      ) {
        this.environmentSteeringQueued = true;
        this.queueSteering(
          this._buildEnvironmentCorrection(result),
          'orchestrator'
        );
        logger.warn('reActLoop:environment_blocked_steering', {
          sessionId: this.config.sessionId,
          iteration: this.state.iteration,
          blockedTurns: this.consecutiveBlockedTurns,
          kinds: result.results.map((r) => r.failureKind ?? '未分类'),
        });
      }
      if (
        this.consecutiveBlockedTurns >= this.config.maxConsecutiveBlockedTurns
      ) {
        logger.warn('reActLoop:environment_blocked triggered', {
          sessionId: this.config.sessionId,
          blockedTurns: this.consecutiveBlockedTurns,
          maxBlockedTurns: this.config.maxConsecutiveBlockedTurns,
          reasons: result.results.map((r) => ({
            tool: r.name,
            kind: r.failureKind,
          })),
        });
        return 'environment_blocked';
      }
      return null;
    }
    // outcome === 'invalid'（模型无效输出 / 工具自身失败）：既有语义逐字保留
    if (this.config.maxConsecutiveInvalidTurns <= 0) return null;
    this.consecutiveInvalidTurns++;
    // 排查锚点：每轮 all-error 时记录失败工具名 + 错误摘要，便于定位根因
    // （常见根因：工具 schema 不兼容本地 LLM、上下文超限导致 LLM 返回非法 tool_call、
    // 工具自身 bug）。错误信息截断 200 字符避免日志膨胀。
    const failedTools = result.results.map((r) => ({
      name: r.name,
      error: (r.error ?? r.output ?? '').slice(0, 200),
    }));
    logger.warn('reActLoop:all-tools-failed (consecutive invalid turn)', {
      // B0-1（2026-10-30）：同上，熔断链日志必须能按会话归因
      sessionId: this.config.sessionId,
      iteration: this.state.iteration,
      consecutiveInvalidTurns: this.consecutiveInvalidTurns,
      maxConsecutiveInvalidTurns: this.config.maxConsecutiveInvalidTurns,
      failedToolCount: result.results.length,
      failedTools,
    });
    if (
      this.consecutiveInvalidTurns >= this.config.maxConsecutiveInvalidTurns
    ) {
      logger.warn('reActLoop:circuit_breaker triggered', {
        // B0-1（2026-10-30）：熔断点必须能按会话归因
        sessionId: this.config.sessionId,
        consecutiveInvalidTurns: this.consecutiveInvalidTurns,
        maxConsecutiveInvalidTurns: this.config.maxConsecutiveInvalidTurns,
        lastFailedTools: failedTools,
      });
      return 'invalid';
    }
    return null;
  }

  /**
   * INV-EC-A5（S3/A5，2026-11-30）：**环境阻塞的纠偏指令**（下一轮 reason 前经 steering 注入）。
   *
   * 为什么要它：阻塞分型只告诉骨架「别再烧轮次」，但模型并不知道**为什么被拦、该怎么改**；
   * 没有纠偏时它只会换写法盲试（真机：`findstr`/`git log` 连续 11 次转审批后才被迫收尾）。
   *
   * 口径：**只给可执行的改道方向**（按失败分类派生），不重复规则全文、不猜具体工具；
   * ruleId 等细节已在工具结果的 `error` 文本里（本条只截取摘要，避免上下文膨胀）。
   */
  private _buildEnvironmentCorrection(result: ActResult): string {
    const blocked = result.results.filter((r) => r.status === 'error');
    const kinds = [
      ...new Set(blocked.map((r) => r.failureKind ?? '未分类')),
    ].join(' / ');
    // P0-2（2026-12-08）：只有"执行前被拦"才算未真正执行；`sandbox_write_denied`
    // 的命令已经跑过，其输出是有效证据，不得一并说成"未执行"。
    const executedWithOutput = blocked.filter(
      (r) => r.failureKind === 'sandbox_write_denied'
    );
    const notExecuted = blocked.filter(
      (r) => r.failureKind !== 'sandbox_write_denied'
    );
    const executedNote =
      executedWithOutput.length > 0
        ? `，另有 ${executedWithOutput.length} 个已执行但部分写入被沙箱拒绝（其输出仍可参考）`
        : '';
    const details = blocked
      .slice(0, 3)
      .map(
        (r) =>
          `- ${r.name} → ${r.failureKind ?? '未分类'}：${(r.error ?? '')
            .replace(/\s+/g, ' ')
            .slice(0, 120)}`
      )
      .join('\n');
    return (
      `环境阻塞（${kinds}）：本轮 ${notExecuted.length} 个工具调用未真正执行` +
      `${executedNote}，重复同一写法不会改变结果。请先改道再重试：\n${details}\n` +
      '改道指引：\n' +
      '- 安全拦截 / 权限拒绝：把复合命令拆成单条、去掉重定向与管道；只读查询改用专用只读工具；需要放行时向用户说明是哪条规则。\n' +
      '- 内联代码 / 多行 shell 被拦或写工作区失败：改用 file_write 把脚本写入工作区，再用允许的解释器运行脚本文件（如 `python <file>` / `node <file>`）；不要反复改写 `python -c` 或 shell 重定向。\n' +
      '- 环境不可用：先探测工作区与命令是否存在（如 pwd / where），再决定下一步。\n' +
      '- 无法推进：调用 ask_user_question 说明缺少什么，不要反复重试同一调用。\n' +
      '本次改道后若仍被环境阻塞，本轮将收尾（不会无限重试）。'
    );
  }

  /**
   * LRO-09 步骤 3：`environment_blocked` 的用户可见结论（写入 `state.lastError`）。
   *
   * 口径由 spec §4.3 定，拍板结论（2026-10-26）：
   * - 每个被拦调用给出「工具 → 分类」与原因（原因文本已含 `[rule=…]`，即 ruleId **只给用户**）；
   * - **不自动重试**：只给放行/修复入口，由用户处理后重发本条消息。
   */
  private _formatEnvironmentBlocked(result: ActResult): string {
    const blocked = result.results.filter((r) => r.status === 'error');
    const shown = blocked
      .slice(0, 5)
      .map(
        (r) =>
          `- ${r.name} → ${r.failureKind ?? '未分类'}：${(r.error ?? '')
            .replace(/\s+/g, ' ')
            .slice(0, 120)}`
      );
    const more =
      blocked.length > shown.length
        ? `\n- …另有 ${blocked.length - shown.length} 个同类调用`
        : '';
    return (
      `本轮无法继续：${blocked.length} 个工具调用被环境拦截` +
      `（连续 ${this.consecutiveBlockedTurns} 轮），继续重试不会改变结果。\n\n` +
      `${shown.join('\n')}${more}\n\n` +
      `请按上述提示放行/修复后**重新发送本条消息**（本次不会自动重试）。`
    );
  }

  /**
   * G-1（2026-10-11）：**每日预算**的逐轮复检钩子（默认放行）。
   *
   * 骨架在此只提供"每轮可判定一次"的接缝；**对话类**子类（`ReActToolLoop`）覆盖为真实判定。
   * 与上方 `config.budget`（**上下文窗口**预算）正交：后者管单次请求的上下文上限，
   * 本钩子管**进程级日额度**（Spec `daily-budget-over-limit-ux.md` §1.2 G-1）。
   */
  protected dailyBudgetAllowsNextTurn(): boolean {
    return true;
  }

  // ==========================================
  // Main Loop (async generator)
  // ==========================================

  async *run(input: TInput): AsyncGenerator<ReActEvent, TResult> {
    let context: TContext | undefined;

    try {
      while (true) {
        // --- Check abort ---
        if (this.config.abortSignal?.aborted) {
          this.state.phase = 'aborted';
          yield { type: 'aborted' };
          return this.finalize(this.state, context);
        }

        // --- Max iterations / 强制收敛 ---
        // 2026-12-10：收敛不再改写 maxIterations，改为独立标记（路径 A）——
        // `config.maxIterations` 始终是真实配置值，收尾原因/文案靠 `forceConvergeReason` 区分。
        if (
          this.state.iteration >= this.config.maxIterations ||
          this.forceConvergeRequested
        ) {
          // 2026-12-11：日志键**按事实分家**——收敛不再记进 `max_iterations reached`
          // （否则 grep 日志找 `explore_fatigue_loop` 永远 0 匹配，复盘只会看到"轮次耗尽"）。
          logger.info(
            this.forceConvergeRequested
              ? 'reActLoop:force_converge_stop'
              : 'reActLoop:max_iterations reached',
            {
              maxIterations: this.config.maxIterations,
              iteration: this.state.iteration,
              ...(this.state.forceConvergeReason
                ? { forceConvergeReason: this.state.forceConvergeReason }
                : {}),
            }
          );
          // A1（2026-09-05）：达上限用专门截断 phase，不再置 'completed'——
          // 消费 state.phase 完成态的上层据此区分「截断」与「正常完成」。
          // 2026-12-11：收敛会**先于** steering 注入判定 ⇒ 上一轮排队的纠偏再也不会送达。
          // 不静默：留痕（数量 + 来源），否则复盘只看到"收敛"，查不到"提示被丢了"。
          if (this.forceConvergeRequested && this.steeringQueue.length > 0) {
            logger.warn('reActLoop:steering_dropped_at_converge', {
              sessionId: this.config.sessionId,
              reason: this.state.forceConvergeReason,
              droppedCount: this.steeringQueue.length,
              sources: [...new Set(this.steeringQueue.map((s) => s.source))],
            });
          }
          // 2026-12-10：探索疲劳收敛改置**真实原因相位**（该枚举此前是死配置）。
          // 2026-12-11：原因码由 `state.forceConvergeReason` 自报（`getTerminationReason()`
          // 在 truncated/max_turns 折叠**之前**判别）。
          // 2026-12-11（复查项）：三个收敛码**各自**落专门相位 —— 此前只有探索疲劳有，
          // 另两个借 `'truncated'`，按相位消费的下游会把"收敛"读成"输出被截断"。
          const convergeReason = this.state.forceConvergeReason;
          this.state.phase = isConvergePhase(convergeReason)
            ? convergeReason
            : 'truncated';
          // 对标 openworker/agentscope/hermes（2026-09-01）：达上限产出生效收尾——
          // ① yield 收尾事件（前端可区分"完成"与"被截断"，CS02 状态标记）；
          // ② onMaxIterations 钩子供子类做"不带 tools 的总结请求"（hermes 模式），失败不阻塞。
          // 2026-12-11：收敛事件**携带原因码**——此前只有 `maxIterations`，前端照常渲染
          // 「已达到最大工具轮次限制 (N)」，而 N 是真实上限、收敛发生在更早的轮次。
          yield {
            type: 'max_iterations',
            maxIterations: this.config.maxIterations,
            iteration: this.state.iteration,
            ...(convergeReason ? { forceConvergeReason: convergeReason } : {}),
          };
          await this.onMaxIterations();
          // 2026-12-11：收敛正文的**单一来源**在 app 侧 `terminationOutput` /
          // `forcedConvergeNotice`（按 `forcedConvergeReason` 分家）。骨架不再自写散文——
          // 此前同一句话在 `ReActLoop` 与 `forcedConvergeNotice` 各写一份（⚠️ 前缀还不一致），
          // 改一处忘另一处必然漂移。
          return this.finalize(this.state, context);
        }

        // --- Steering 注入（下沉自 TAORLoop 2026-09-01：骨架统一管理，reason 前生效） ---
        const durableSteering = await this.collectDurableSteering();
        if (durableSteering.length > 0) {
          this.steeringQueue.unshift(...durableSteering);
        }
        if (this.steeringQueue.length > 0) {
          const steering = this.steeringQueue.splice(0);
          await this.onSteering(steering);
        }

        // --- 预算检查（下沉自 TAORLoop 2026-09-01）：耗尽优雅收尾（能力可选接入） ---
        if (this.config.budget && !this.config.budget.canExecute()) {
          if (!this.config.budget.needsGraceCall?.()) {
            logger.info('reActLoop:budget_exhausted', {
              sessionId: this.config.sessionId,
              maxIterations: this.config.maxIterations,
              iteration: this.state.iteration,
            });
            // K1（2026-09-05）：预算耗尽终止不再置 'completed'——消费 phase 完成态的
            // 上层据此区分「预算耗尽」与「正常完成」。
            this.state.phase = 'budget_exhausted';
            await this.onBudgetExhausted('loop');
            return this.finalize(this.state, context);
          }
          logger.warn('reActLoop:budget_grace_call', {
            sessionId: this.config.sessionId,
            iteration: this.state.iteration,
          });
        }

        // --- G-1（2026-10-11）：**日预算**逐轮复检（与上方 `config.budget` 正交） ---
        // 为什么必须每轮：单轮真实消耗不可预知（工具循环基础 30 → 动态 ≤500 轮）⇒ 只在请求
        // 开始判定一次会让"一次进入"把额度跑穿（实测 180%）。收束方式与上方预算分支一致：
        // 置 `budget_exhausted` 相位 + finalize（**不抛错**，由消费侧按相位区分）。
        if (!this.dailyBudgetAllowsNextTurn()) {
          logger.warn('reActLoop:daily_budget_exhausted', {
            sessionId: this.config.sessionId,
            iteration: this.state.iteration,
          });
          this.state.phase = 'budget_exhausted';
          await this.onBudgetExhausted('daily');
          return this.finalize(this.state, context);
        }

        let reasonResult: ReasonResult<TContext>;

        if (this.seededToolCalls && this.seededToolCalls.length > 0) {
          // ==== SEEDED ACTING PHASE（N-42）====
          // 外部已产生工具调用 ⇒ 本轮**跳过 REASON 直接进入 ACT**，使工具在 act() 内真正执行
          // （含 yield 登记/短路 + 工具结果回填）。详见 `seedPendingToolCalls()` 注释。
          const seeded = this.seededToolCalls;
          this.seededToolCalls = null;
          reasonResult = {
            text: '',
            toolCalls: seeded,
            finishReason: 'tool_calls',
          };
          logger.info('reActLoop:seeded_acting', {
            toolCount: seeded.length,
            toolNames: seeded.map((tc) => tc.name),
          });
          yield { type: 'reasoning_end', result: reasonResult };
        } else {
          // --- Compression check (before reasoning) ---
          await this.beforeReasoning(input, context);

          // ==== REASONING PHASE ====
          this.state.phase = 'reasoning';
          yield { type: 'reasoning_start' };

          try {
            // M4（方案 A）：reason 为 generator —— 迭代消费即时事件（增量文本/thinking/phase），
            // 收集 return 值作为 ReasonResult（主循环 await 期间不再吞掉增量输出）。
            // S3（2026-12-11）：**纯转发改 `yield*` 委托** —— 逐帧转发本就是委托语义，
            // 手写 `while (!done)` 只是重复实现"转发 + 取返回值 + 传递 return()"。
            reasonResult = yield* this.reason(input, context);
            context = reasonResult.context ?? context;
            yield { type: 'reasoning_end', result: reasonResult };
          } catch (err) {
            // 三期 F3-3（2026-09-23 修复计划 §六）：收口未 await/未 catch 的 handleError
            //（D4）—— 同文件其它调用点均带 `.catch()`；裸调会在其内部 Promise 拒绝时
            // 产生 unhandled rejection（本处位于 generator 的 catch 分支，不能因此中断收尾）。
            handleError(err, {
              module: 'query:reactLoop',
              action: 'reasoning',
            }).catch(() => {});
            // #2740：预期中止不是 reasoning_error；跳过错误日志/恢复 hook/error phase，
            // 按 aborted 收尾（保留 system_aborted 归因与 handleError 的 EXPECTED_ABORT 口径）。
            if (isAbortReason(err)) {
              if (isSystemAbortReason(err)) this.state.abortSource = 'system';
              this.state.phase = 'aborted';
              logger.debug('reActLoop:reasoning_aborted', {
                error: String(err),
              });
              yield { type: 'aborted' };
              return this.finalize(this.state, context);
            }
            logger.warn('reActLoop:reasoning_error', { error: String(err) });
            const recovered = await this.onReasoningError(err, input, context);
            if (recovered) {
              reasonResult = recovered;
              context = reasonResult.context ?? context;
              yield { type: 'reasoning_end', result: reasonResult };
            } else {
              this.state.phase = 'reasoning_error';
              // P1-3（2026-11-06）：正文给可读摘要；`String(err)` 原文仍在上面的
              // `handleError` + `reActLoop:reasoning_error` 日志里（真机曾把 provider 的
              // `AppError: OpenAI API error (400): {...}` 原文直接当助手正文展示）。
              this.state.lastError = summarizeReasoningError(err);
              yield { type: 'error', message: this.state.lastError };
              return this.finalize(this.state, context);
            }
          }
        }

        // --- No tool calls → done ---
        if (!this.shouldContinue(input, reasonResult)) {
          // 对标 openclaw（2026-09-01）：回合质量检测——无工具调用但输出可疑
          // （空回复/只思考无答案/只计划不行动）时，子类注入重试指令并返回 true，
          // 骨架 continue 再给一次机会（重试上限由子类控制，防死循环）。
          if (await this.onIncompleteTurn(reasonResult, context)) {
            continue;
          }
          // P1-1②（2026-09-28）：**终稿校验**——完整性通过后校验内容合法性（当前为 mermaid
          // 结构预检）。不合格则注入修正指令并返回 true，同样再给一轮（上限由子类控制）。
          // 顺序不可颠倒：先"有没有交付"，再"交付得对不对"。
          if (await this.onFinalOutputValidation(reasonResult, context)) {
            continue;
          }
          // 二期 R5（2026-09-23 修复计划 §六，精化 1 的真病根）：**不再无条件写
          // 'completed'** —— getTerminationReason() 的每一路判别都读 phase，此处提前
          // 写死会把"超时/截断"等**更具体**的原因折叠成"正常完成"（上层无从据实收尾）。
          // 仅在仍处"进行中"相位时才落 completed；子类在 shouldContinue 中置入的
          // 更具体相位（如 'timeout'）必须原样保留。
          if (
            this.state.phase === 'reasoning' ||
            this.state.phase === 'acting'
          ) {
            this.state.phase = 'completed';
          }
          return this.finalize(this.state, context);
        }

        // ==== ACTING PHASE ====
        this.state.phase = 'acting';
        this.state.pendingToolCalls = reasonResult.toolCalls;
        yield {
          type: 'acting_start',
          toolCount: reasonResult.toolCalls.length,
        };

        let actResult: ActResult;
        try {
          // Emit per-tool start events
          for (const tc of reasonResult.toolCalls) {
            yield {
              type: 'tool_start',
              callId: tc.id,
              name: tc.name,
              // 携带工具参数：转换层据此下发 arguments，前端 ToolCallGroup 展示"人话"摘要
              input: tc.input,
              messageId: this.getCurrentMessageId(),
            };
          }
          // v3：act 同为 generator（交互工具可产出 question/question_waiting 事件）。
          // S3（2026-12-11）：消费改 `yield*` 委托（转发 + 取返回值 + 传递 `.return()` 一次完成）；
          // `finally` 保留为**幂等收尾**（自然结束时 no-op），保证 act 内部 finally
          // （清理 pendingInteractions）在任何终止路径都执行。
          const actIter = this.act(reasonResult.toolCalls, context);
          try {
            actResult = yield* actIter;
          } finally {
            // v3：外层 for-await 提前终止（请求取消）时，确保 act 内部 finally（清理 pendingInteractions）执行
            try {
              await actIter.return(undefined as never);
            } catch {
              // 忽略 return 阶段错误（@ignore-catch）
            }
          }
        } catch (err) {
          handleError(err, { module: 'query:reactLoop', action: 'acting' });
          actResult = {
            results: reasonResult.toolCalls.map((tc) => ({
              toolCallId: tc.id,
              name: tc.name,
              status: 'error' as const,
              error: String(err),
            })),
            allSucceeded: false,
            anyAborted: false,
          };
        }

        // Emit per-tool end events
        for (const r of actResult.results) {
          yield {
            type: 'tool_end',
            callId: r.toolCallId,
            result: r,
            messageId: this.getCurrentMessageId(),
          };
        }
        yield { type: 'acting_end', result: actResult };

        // --- 阶段 A（A1-d）：yield 短路 ---
        // 本轮以 sessions_yield 让出 turn（act 已把等待登记写入 YieldRegistry）：
        // 不再进入下一轮 reason（让出后模型不应继续执行），直接收尾。
        // 会话对外状态保持 running；子代理全部结算后由恢复通路开启新 turn。
        if (actResult.yielded) {
          this.state.phase = 'yielded';
          yield { type: 'yielded' };
          return this.finalize(this.state, context);
        }

        // --- 2026-11-06（审批根因簇 P0-2）：等待审批 ⇒ 立即收尾 ---
        // 本轮已有工具提交审批卡片：不再进入下一轮 reason。原实现让模型带着
        // 「已提交审批，请勿编造替代方案」继续跑（真机单回合 200 轮 / 33 分钟 / 15 张卡过期）；
        // 更关键的是，后续轮的 assistant 消息会覆盖"最后一条含 tool_calls 的消息"，
        // 导致审批落地时 resumeStream 找不到可重放的调用（日志实证「所有工具已完成，无需恢复」）。
        // 收尾后由 `triggerResumeAfterApproval` → `resumeStream` 重放该 tool_call。
        if (actResult.awaitingApproval) {
          this.state.phase = 'awaiting_approval';
          logger.info('reActLoop:awaiting_approval_stop', {
            iteration: this.state.iteration,
            toolCount: actResult.results.length,
            toolNames: actResult.results.map((r) => r.name),
          });
          return this.finalize(this.state, context);
        }

        // --- D 项（2026-08-30）：无进展熔断 ---
        // 连续 maxRepeatedRounds 轮"工具名+状态"签名完全相同 → 视为死循环。
        // 实测案例：模型反复 tool_search select:skills_list 等（组合略有变化但
        // 无实质进展）跑满 249 轮——all-error 熔断（config list 成功）与
        // maxIterations（300）均未拦截。签名重复检测在轮级提前终止。
        const repeatedThreshold = this.config.maxRepeatedRounds ?? 3;
        if (repeatedThreshold > 0) {
          // 2026-08-31：签名纳入工具参数——相同工具+相同参数连续 N 轮才算无进展。
          // P5（2026-09-01）：knowledge_save 签名仅取 title——模型对同一标题反复
          // "微调"（改 category/tags/格式）会改 content 参数绕过签名检测，实测
          // 25-30 轮 skipped↔updated 交替耗尽 maxIterations。按 title 归一化后，
          // 同一标题的重复保存立即判为无进展（窗口化检测 3 次即熔断）。
          const sig = buildRoundSignature({
            results: actResult.results,
            toolInputs: reasonResult.toolCalls.map((tc) => ({
              id: tc.id,
              input:
                tc.name === 'knowledge_save' &&
                typeof tc.input === 'object' &&
                tc.input !== null
                  ? {
                      title: (tc.input as Record<string, unknown>).title,
                    }
                  : // P15（2026-09-01）：file_write/file_edit 签名取文件路径 + 内容特征
                    // （不再用参数 JSON 全文——截断 200 字符会让增量写同一文件的签名相同，
                    // 误判"无进展"熔断，实测模型分 4 轮写同一 HTML，第 3 轮被 no_progress）。
                    // P1-2（2026-11-06）：file_edit 没有 `content` ⇒ 旧口径长度恒为 0，
                    // 同文件的不同编辑签名坍缩 ⇒ 误熔断（见 loopGuard.fileToolSignatureArgs）。
                    (tc.name === 'file_write' ||
                        tc.name === 'FileWriteTool' ||
                        tc.name === 'write_file' ||
                        tc.name === 'file_edit' ||
                        tc.name === 'FileEditTool' ||
                        tc.name === 'edit_file') &&
                      typeof tc.input === 'object' &&
                      tc.input !== null
                    ? fileToolSignatureArgs(tc.input as Record<string, unknown>)
                    : tc.input,
            })),
          });
          this.recentRoundSignatures.push(sig);
          // P10（2026-09-01）：窗口扩至 10 轮——原 6 轮内同签名 3 次即熔断过激，
          // 正常多步任务（加载技能→搜索→抓取）前几轮探索会被误杀（实测 3 轮即掐断）。
          const windowSize = Math.max(repeatedThreshold * 2, 10);
          if (this.recentRoundSignatures.length > windowSize) {
            this.recentRoundSignatures.shift();
          }
          if (isRepeatedLoop(this.recentRoundSignatures, repeatedThreshold)) {
            const toolNames = reasonResult.toolCalls
              .map((tc) => tc.name)
              .filter(Boolean);
            const blockedOnExternal = toolNames.some((n) =>
              EXTERNAL_FETCH_TOOLS.has(n)
            );
            // P10（2026-09-01）：外部内容获取卡住（反爬/来源不可访问）时，给模型
            // 1 次"求助机会"——注入 steering 让模型调用 ask_user_question 请求正文/
            // 换源，而非立即熔断（此前 3 轮即掐断，任务刚开始就被拦截，体验"没执行"）。
            if (blockedOnExternal && !this.externalHelpRequested) {
              this.externalHelpRequested = true;
              this.queueSteering(
                '你多次尝试获取外部内容（网页/文章/技能）均未成功，可能因反爬或来源不可访问。' +
                  '请调用 ask_user_question 向用户说明情况并提供选项：提供文章正文、更换可访问的来源链接、或放弃该子任务。',
                'loop-guard'
              );
              this.recentRoundSignatures = []; // 重置窗口，给模型空间执行求助
              logger.warn('reActLoop:external_fetch_stuck_help_requested', {
                iteration: this.state.iteration,
                lastSignature: sig,
              });
              // 不熔断，继续循环（下一轮 reason 前 steering 注入）
            } else if (
              this.repeatCorrectionPending &&
              !this.repeatCorrectionDeferred
            ) {
              // P2-3 配套（2026-09-22）：**软纠偏优先于硬熔断**。
              // 纠偏指令已于本轮注入（`_injectRepeatCallCorrection`），必须让模型至少
              // 跑一轮去响应它；否则纠偏与熔断在同一轮判定、硬熔断抢先收尾，纠偏永不生效
              // （实测 chat-export-1790038432335.md：纠偏 23:23:37.271 / 熔断 .379）。
              // 让路只给 1 次：模型无视纠偏再重复 ⇒ 下一轮正常熔断，不会无限循环。
              this.repeatCorrectionDeferred = true;
              this.repeatCorrectionPending = false;
              this.recentRoundSignatures = []; // 重置窗口，给模型空间执行纠偏
              logger.warn('reActLoop:no_progress_deferred_for_correction', {
                iteration: this.state.iteration,
                repeatedRounds: repeatedThreshold,
                lastSignature: sig,
              });
              // 不熔断，继续循环（纠偏指令已在下一轮 reason 的消息队列中）
            } else {
              logger.warn('reActLoop:no_progress_loop', {
                iteration: this.state.iteration,
                repeatedRounds: repeatedThreshold,
                lastSignature: sig,
              });
              this.state.phase = 'no_progress';
              // 2026-09-01 P1 降级提示：任务卡在外部内容获取时，给出可操作指引而非冰冷报错。
              const completedTip =
                this.completedWork.length > 0
                  ? `已完成：${this.completedWork.join('；')}。`
                  : '';
              // P8（2026-09-01）：不 yield error 事件（前端弹异常），finalize 附加 lastError。
              // P12（2026-09-01）：有已完成工作时不追加负面词——任务已部分/全部完成，
              // 正常收尾即可（用户要的是干净汇报，不是熔断吓人提示）。
              // 仅完全无进展（无 completedWork）才给出结束说明（2026-09-22 起改为可操作文案）。
              if (blockedOnExternal) {
                this.state.lastError = `${completedTip}您提供的网页链接因反爬/访问限制无法自动抓取。您可以提供文章正文，或更换可访问的链接，我将继续处理。`;
              } else if (this.completedWork.length > 0) {
                this.state.lastError = `${completedTip}本次任务已处理完毕。如有其他需求，请继续告诉我。`;
              } else {
                // 2026-09-22 可读化：原为"工具循环无实质进展，任务已结束。"——用户只看到
                // 这句（且合并了空正文，实测用户回问"你挂了？"）。改为说明**重复了什么**、
                // 为什么停下、以及可操作的下一步。
                const repeatedTools =
                  toolNames.length > 0
                    ? [...new Set(toolNames)].join('、')
                    : '相同工具';
                this.state.lastError =
                  `我连续 ${repeatedThreshold} 轮重复调用 ${repeatedTools} 且没有新进展，已停下以免继续空转。` +
                  `可以：① 指出具体要查看的文件或位置；② 换一种问法；③ 让我改用其它方式排查。`;
              }
              return this.finalize(this.state, context);
            }
          }
        }

        // ==========================================
        // P14（2026-09-01）：探索预算 + 探索疲劳——信息收集任务收敛保护
        // ==========================================
        const externalExploreCount = reasonResult.toolCalls.filter((tc) =>
          EXTERNAL_FETCH_TOOLS.has(tc.name)
        ).length;
        // 2026-12-12：探索调用本身也要交给 `observeExploreRound`（取目标键判重复度）
        const roundExploreCalls = reasonResult.toolCalls.filter(isExploreCall);
        const roundExploreCount = roundExploreCalls.length;
        const localExploreCount = roundExploreCount - externalExploreCount;
        // 2026-12-10：todo 弱产出信号（completed 数较上次增加；防刷 todo）
        let roundTodoCompleted = 0;
        for (const tc of reasonResult.toolCalls) {
          if (tc.name === 'todo_write' || tc.name === 'TodoWriteTool') {
            roundTodoCompleted = Math.max(
              roundTodoCompleted,
              countCompletedTodos(tc)
            );
          }
        }
        const todoAdvanced = roundTodoCompleted > this.lastTodoCompletedCount;
        this.lastTodoCompletedCount = Math.max(
          this.lastTodoCompletedCount,
          roundTodoCompleted
        );
        const roundHasProductive =
          reasonResult.toolCalls.some(isProductiveCall) || todoAdvanced;
        // R1（2026-12-08）：本轮已给出实质文字结论 ⇒ 本轮**不算探索轮**。
        // 2026-12-11：窗口推进 / 疲劳判定 / 复核计数统一在 `observeExploreRound`（见该函数注释）。
        const roundHasSubstantiveText =
          (reasonResult.text ?? '').trim().length >= SUBSTANTIVE_TEXT_MIN_CHARS;
        // C9（2026-12-12）：疲劳画像按 run 的**探索构成**分层（本地取证为主 ⇒ 20/14，
        // 外部抓取过半 ⇒ 12/8）。计数含本轮 ⇒ 画像随 run 自然收紧/放宽，无额外状态。
        // 2026-12-12（自检补口）：**提示后沿用冻结画像** —— 否则中途切画像会让"窗口长度 ≥ window"
        // 恒假，把已发提示的强制收敛无限延后（见 `exploreFatigueProfile` 字段注释）。
        const fatigueProfile =
          this.exploreFatiguePrompted && this.exploreFatigueProfile
            ? this.exploreFatigueProfile
            : resolveFatigueProfile({
                externalExploreCalls:
                  this.externalExploreCalls + externalExploreCount,
                localExploreCalls: this.localExploreCalls + localExploreCount,
              });
        const observed = observeExploreRound({
          window: this.exploreRecentWindow,
          profile: fatigueProfile,
          roundExploreCalls,
          roundHasProductive,
          roundHasSubstantiveText,
          fatiguePrompted: this.exploreFatiguePrompted,
          recheck: this.exploreFatigueRecheck,
        });
        const fatigueRounds = observed.fatigueRounds;
        const exploreFatigue = observed.fatigue;
        this.exploreFatigueRecheck = observed.recheck;
        this.exploreCalls += roundExploreCount;
        this.externalExploreCalls += externalExploreCount;
        this.localExploreCalls += localExploreCount;

        // 方案 A：探索预算——外部/本地任一达阈值且未提示过 → 强制整合（软提示，只 1 次）
        const budgetReached =
          this.externalExploreCalls >= EXPLORE_BUDGET ||
          this.localExploreCalls >= LOCAL_EXPLORE_BUDGET;
        // 2026-12-11（INV-EC-A5：先纠偏、后收尾）：本轮刚发出软提示时**不得**同轮硬收敛。
        // 一次性大批探索（一轮几十次调用）会让累计值直接跨过 2× 硬线 ⇒ 旧实现同轮
        // 既排队软提示又请求收敛，而收敛在循环顶部先于 steering 注入判定 ⇒ 提示被丢弃，
        // 模型从未看到"停止搜索、先整合"的指令。与 2026-09-05 修的 no_progress 同源。
        let budgetPromptedThisRound = false;
        if (budgetReached && !this.exploreBudgetPrompted) {
          this.exploreBudgetPrompted = true;
          budgetPromptedThisRound = true;
          this.queueSteering(buildExploreBudgetSteering(), 'loop-guard');
          this.recentRoundSignatures = []; // 重置签名窗口，给模型收敛空间
          logger.warn('reActLoop:explore_budget_reached', {
            iteration: this.state.iteration,
            exploreCalls: this.exploreCalls,
            externalExploreCalls: this.externalExploreCalls,
            localExploreCalls: this.localExploreCalls,
          });
        } else if (exploreFatigue && !this.exploreFatiguePrompted) {
          // 方案 B（第一步）：探索疲劳——窗口内探索占比高且无产出 → 软提示
          this.exploreFatiguePrompted = true;
          // 2026-12-11：**不再清空窗口**（清空 = 硬收敛还需再积满 12 轮 ⇒ 稳定停在第 24 轮）。
          // 硬收敛改由 `exploreFatigueRecheck` 计数裁决，窗口继续参与疲劳判定。
          this.exploreFatigueRecheck = 0;
          // 2026-12-11：复核轮数按**探索构成**冻结（外部抓取为主 ⇒ 3 轮，本地取证 ⇒ 4 轮）
          this.exploreFatigueRecheckLimit = resolveFatigueRecheckRounds({
            externalExploreCalls: this.externalExploreCalls,
            localExploreCalls: this.localExploreCalls,
          });
          // C9（2026-12-12）：画像与复核上限**同一时机冻结**（复核期沿用提示当时的尺子）
          this.exploreFatigueProfile = fatigueProfile;
          this.queueSteering(
            buildExploreFatigueSteering(this.exploreFatigueRecheckLimit),
            'loop-guard'
          );
          this.recentRoundSignatures = [];
          logger.warn('reActLoop:explore_fatigue_prompted', {
            sessionId: this.config.sessionId,
            iteration: this.state.iteration,
            fatigueRounds,
            // 2026-12-12：同时留"本轮探索调用数"——区分"读了很多新文件"与"重复读同一批"
            exploreCallsThisRound: roundExploreCount,
            fatigueWindow: fatigueProfile.window,
            fatigueRatio: fatigueProfile.ratio,
            recheckLimit: this.exploreFatigueRecheckLimit,
            externalExploreCalls: this.externalExploreCalls,
            localExploreCalls: this.localExploreCalls,
          });
        } else if (
          exploreFatigue &&
          this.exploreFatiguePrompted &&
          this.exploreFatigueRecheck >= this.exploreFatigueRecheckLimit
        ) {
          // 方案 B（第二步）：软提示后**复核窗口内**仍全是探索、无任何产出 ⇒ 强制收敛
          //（2026-12-07：不直接硬熔断——先让模型用 `onMaxIterations` 交付已掌握信息）。
          logger.warn('reActLoop:explore_fatigue_loop', {
            sessionId: this.config.sessionId,
            iteration: this.state.iteration,
            fatigueRounds,
            recheckRounds: this.exploreFatigueRecheck,
            exploreCalls: this.exploreCalls,
          });
          this.requestForceConverge('exploration_fatigue');
        }

        // 2026-12-07：预算二次触顶（外部 2× / 本地 2×）⇒ 强制收敛。
        // 一次软提示后仍持续探索、且无产出型工具 ⇒ 继续跑只会放大重复读取与上下文压力。
        // 2026-12-11：刚发软提示的这一轮跳过（先让模型看到纠偏，再判定是否仍不收敛）。
        if (
          !budgetPromptedThisRound &&
          (this.externalExploreCalls >= EXPLORE_BUDGET * 2 ||
            this.localExploreCalls >= LOCAL_EXPLORE_FORCE_BUDGET)
        ) {
          this.requestForceConverge('explore_budget_exhausted');
        }

        // --- Advance iteration ---
        this.state.iteration++;
        this.state.pendingToolCalls = [];

        // --- Circuit breaker（LRO-09 步骤 3：双预算 —— 环境阻塞 / 模型无效输出分型）---
        const breaker = this.checkCircuitBreaker(actResult);
        if (breaker === 'environment_blocked') {
          this.state.phase = 'environment_blocked';
          // ⚠️ 必须同批写 lastError：本相位属 `error` 族「透传 lastError」策略，
          // 为空 ⇒ 正文空 ⇒ 被空消息护栏拒持久化（见 terminationOutput 注释）。
          this.state.lastError = this._formatEnvironmentBlocked(actResult);
          yield { type: 'error', message: this.state.lastError };
          return this.finalize(this.state, context);
        }
        if (breaker === 'invalid') {
          this.state.phase = 'circuit_breaker';
          // 2026-10-19：把**最近一次失败的工具与原因**带进用户可见错误，
          // 否则只剩一句 "consecutive invalid turns exceeded"，无法定位根因
          //（实测：PowerShell allowlist 误拒 `& node …` 时用户只能看到这句）。
          const lastFailure = actResult.results.find(
            (r) => r.status === 'error'
          );
          const failureDetail = lastFailure
            ? `（最近失败：${lastFailure.name} — ${(
                lastFailure.error ??
                lastFailure.output ??
                ''
              ).slice(0, 160)}）`
            : '';
          this.state.lastError = `circuit_breaker: consecutive invalid turns exceeded${failureDetail}`;
          yield {
            type: 'error',
            message: this.state.lastError,
          };
          return this.finalize(this.state, context);
        }

        yield { type: 'iteration_end', iteration: this.state.iteration };
      }
    } catch (err) {
      handleError(err, { module: 'query:reactLoop', action: 'run' });
      this.state.phase = 'internal_error';
      this.state.lastError = String(err);
      yield { type: 'error', message: String(err) };
      return this.finalize(this.state, context);
    }
  }

  /** 获取当前状态（用于外部监控） */
  getState(): Readonly<ReActState> {
    return this.state;
  }

  /**
   * 便捷入口（A2）：完整收集事件流并返回最终结果（非流式消费）。
   * 供非流式调用点 / 需 Promise<TResult> 的调用方使用（M4）。
   */
  async runCollect(input: TInput): Promise<TResult> {
    const iter = this.run(input);
    let r = await iter.next();
    while (!r.done) {
      r = await iter.next();
    }
    return r.value;
  }

  /**
   * 声明中止来源（二期 O2-1）。
   *
   * 供**系统侧**中止的调用方在 `abort()` 前显式标记（如传输断线、会话清理）；
   * 不标记 ⇒ 缺省 `'user'`（既有语义不变）。之所以不并入 `abort()` 签名：`TAORLoop`
   * 已用 `abort(saveCheckpoint?: boolean)` 覆写该方法（落检查点语义），签名不可复用。
   * 走外部 AbortSignal 的路径无需调用本方法 —— 直接 `controller.abort(SYSTEM_ABORT_REASON)`
   * 即由构造函数透传来源。
   */
  markAbortSource(source: AbortSource): void {
    this.state.abortSource = source;
  }

  /** 中止循环 */
  abort(): void {
    this.state.phase = 'aborted';
    // D6（2026-09-17）：直接中止骨架自有控制器——原经 config.abortSignal 上
    // _controller 私有字段的类型断言反向传播中止，字段改名/转 #private 后
    // 中止会静默失效且无编译报错（对齐 SubAgentEngine 的 abortController 显式传递）
    this._abortController.abort();
  }
}
