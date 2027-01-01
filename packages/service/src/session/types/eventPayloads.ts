/**
 * 事件载荷映射（LiriEventMap）—— 自 events.ts 拆出（R04-001 巨型文件治理）
 *
 * 拆分只搬载荷、不改语义：事件类型联合（LiriEventType）、事件信封（LiriEvent<T>）、
 * 分类与工具类型仍留在 ./events.ts。§1.6「模型可见 ⇔ 已落盘」的三处同步机制不变：
 *   ① ./events.ts 的 LiriEventType 联合；
 *   ② 本文件的 LiriEventMap 载荷（由 LiriEvent<T>.data: LiriEventMap[T] 泛型索引强制）；
 *   ③ ./knownEventTypes.ts 的 ALL_SESSION_EVENT_TYPES 清单（文件末穷尽断言）。
 */

import type { DataAttachment } from '@openliri/kernel';
// B2-2（2026-09-23）：目标事件载荷复用 Goal 域的既有词表（单一来源，不另立联合类型）
// 2026-10-01 B11 前置 P1（D-223）：词表已下沉**类型中心** `@modules/types/goal`(core) ——
// 本文件由此**不再依赖 `@modules/tasks`(app)**，为其迁往 `session/types/`(service) 扫清
// `service -> app` 传递倒挂（B11 blocker ②）。
import type {
  TaskGoalStatus,
  TaskGoalUpdateReason,
  GoalTemplateKind,
  GoalDeviationSeverity,
} from '@shared/types/goal-types';
// P1-1②（2026-09-28）：输出校验问题项复用校验器的既有形状（单一来源，不复制字段定义）
// P6（2026-11-01）：`utils` 迁入 `packages/infra` 后，infra 包的 R6 边界禁止包内引用 core
// ⇒ 问题项接口的唯一事实源回到 `@modules/utils/mermaidLint`（`types/mermaid.ts` 已删除）。
import type { MermaidLintIssue } from '@openliri/infra/utils/mermaidLint';
// P2-3（2026-10-27）：工具失败分类随 `tool/result` 落盘（与 `ToolResult.failureKind` 同源）
import type { ToolFailureKind } from '@openliri/infra/utils/toolContract/ToolResult';
import type { ToolResultImage } from '@openliri/infra/utils/toolContract/ToolResult';

/**
 * Steering 注入**来源**（2026-10-08，架构治理 P1 · §1.6 红线审计修复）。
 *
 * 为什么在这里：`context/steering` 载荷的 `source` 字段类型；同时是该契约的**单一事实源**
 * —— 会话骨架（`query/ReActLoop` 的 `steeringQueue`，app 层）向下引用它（app → service，合法）。
 * 闭环集合：新增注入点若不属于既有分类，应在此扩展（而非在调用点写裸字符串）。
 */
/** #2908：steering 严重度分级：仅 blocker 允许阻断/停机，info 可被模型忽略 */
export type SteeringSeverity = 'info' | 'warn' | 'blocker';

export type SteeringSource =
  /** 用户中途注入（`POST /v1/sessions/:id/steer`） */
  | 'user'
  /** 断点恢复摘要（`ChatManager` durable resume） */
  | 'durable-resume'
  /** 编排器注入（如安全拦截 ⇒ 改道指令） */
  | 'orchestrator'
  /** 预算/收尾类（主会话预算触顶 ⇒ 收尾指令） */
  | 'budget'
  /** 终稿校验回喂（如 mermaid 结构预检未过） */
  | 'validation'
  /** 循环守卫（探索预算 / 探索疲劳 / 收敛窗口 / 工具结果后处理） */
  | 'loop-guard'
  /** 未归类（如构造期 `steeringMessages` 初始注入） */
  | 'other'
  /** 工作目录变更的模型可见通知（2026-12-26，DSH working-directory 对齐） */
  | 'workspace'
  /** 定时任务投递（Phase 1 / Task 1-1：Cron 目标会话 follow-up） */
  | 'schedule';

/**
 * 一次 LLM 请求尝试的**结局归因**（`request/end.outcome` 的单一事实源）。
 *
 * 契约来源：`.trae/specs/request-boundary-events.md` v0.3（D8）与
 * `INV-EC-O6`（每次尝试必须可重建 + 禁止静默重试）。
 *
 * **每个字面量都对应一个既有判定分支**（归因与判据同源，读端不得按文案反推）：
 * - `success`：正常收口（含纯 `tool_calls` 响应）；
 * - `truncated_retry`：`max_tokens` 截断且有正文 ⇒ 放大预算**续写**；
 * - `truncated_exhausted`：截断且重试预算耗尽 ⇒ 按现状收口；
 * - `budget_degraded_retry`：截断**无正文** ⇒ 注入收敛指令 + 更小预算重发一轮；
 * - `context_degraded_retry`：上下文溢出 ⇒ 降低窗口后重发一轮；
 * - `give_up`：降级一轮后仍无产出 ⇒ 放弃本轮；
 * - `error`：流/请求失败（含 TTFB 超时、chunk 间停滞超时）；
 * - `aborted`：客户端中止（消费方 `.return()` 关闭生成器 / 预期中断）。
 */
export const REQUEST_END_OUTCOME = {
  success: 'success',
  truncatedRetry: 'truncated_retry',
  truncatedExhausted: 'truncated_exhausted',
  budgetDegradedRetry: 'budget_degraded_retry',
  contextDegradedRetry: 'context_degraded_retry',
  giveUp: 'give_up',
  error: 'error',
  aborted: 'aborted',
} as const;

/** `request/end.outcome` 的取值域（由 {@link REQUEST_END_OUTCOME} 派生，不重复维护） */
export type RequestEndOutcome =
  (typeof REQUEST_END_OUTCOME)[keyof typeof REQUEST_END_OUTCOME];

/**
 * 取值域清单（读端校验 / 测试用；**由上面的对象派生**，避免两份真值）。
 *
 * 为什么还要一个对象：状态字面量门禁（`lint:state-ratchet`）要求状态词以**常量**引用，
 * 不允许在比较/分支处裸写 `'aborted'` / `'error'` 之类的字面量。
 */
export const REQUEST_END_OUTCOMES: readonly RequestEndOutcome[] =
  Object.values(REQUEST_END_OUTCOME);

// ─── 事件载荷映射 ───────────────────────────────────────────────────────────

/**
 * 事件载荷类型映射
 *
 * 每个事件 type 对应一个 data 类型，确保类型安全。
 * 字段命名与现有 Message 类型保持一致，便于迁移器复用。
 */
export interface LiriEventMap {
  /** 新一轮对话开始 */
  /** 每轮统一路由决策（#1619，log-only；每轮收尾写入，供回放/遥测） */
  'route/decision': {
    /** 用户输入预览（≤160 字符） */
    messagePreview: string;
    mode: 'plan_driven' | 'code_mode' | 'standard';
    reasons: string[];
    taskCategory:
      | 'coding'
      | 'research'
      | 'agent'
      | 'general'
      | 'explore'
      | 'plan'
      | 'verification'
      | 'translation';
    modelTaskType: 'chat' | 'coding' | 'agent';
    complexity: string;
    dangerousTool: boolean;
    planDrivenEligible: boolean;
    codeModeEnabled: boolean;
    codeModeHit: boolean;
    codeModeTrafficPercent: number;
    codeModeHash: number;
    decidedAt: number;
    /** #1619：专用预设与可回放维度（可选：历史事件缺省） */
    presetId?:
      | 'coding'
      | 'research'
      | 'agent'
      | 'general'
      | 'explore'
      | 'plan'
      | 'verification'
      | 'translation';
    role?: string;
    toolSurface?: string[] | 'all';
    promptFragment?: string;
    confidence?: number;
    source?: 'chat' | 'pdca' | 'subagent';
    /** 可选遥测维度（由后续轮次/观测回填或测试构造） */
    costUsd?: number;
    latencyMs?: number;
    success?: boolean;
    gateResult?: 'passed' | 'failed' | 'skipped' | string;
    userCorrection?: boolean;
  };

  /** #1618：计划工件生命周期事件（提交/批准/修订/拒绝；log-only） */
  'plan/artifact': {
    action: 'submitted' | 'approved' | 'revision_requested' | 'rejected';
    planId: string;
    revision: number;
    status: 'pending_review' | 'revision_requested' | 'rejected' | 'approved';
    title?: string;
    feedback?: string;
    rejectionReason?: string;
    at: number;
  };

  /** #1618：Plan/Do 工作模式切换事件（log-only） */
  'session/work_mode_changed': {
    workMode: 'plan' | 'do';
    previous?: 'plan' | 'do';
    at: number;
  };

  'turn/start': {
    /** Turn 编号（从 1 开始） */
    turn: number;
    /** 触发本轮的用户消息 seq（若有） */
    userMessageSeq?: number;
  };

  /** 本轮结束（含错误信息） */
  'turn/end': {
    turn: number;
    /**
     * 结束原因。
     * 阶段 A（A1-d）增 `'yielded'`：本轮以 `sessions_yield` 让出 turn，
     * 会话对外状态保持 running，待子代理结算后由恢复通路开启新 turn。
     */
    finishReason?:
      | 'stop'
      | 'length'
      | 'tool_use'
      | 'error'
      | 'canceled'
      | 'yielded'
      /**
       * 人工复位（2026-12-11 补登记）：`recovery/manualTurnClose` 在用户确认"这一轮结束"时
       * 补写的**非合成** closer。此前该值已在生产写入（`MANUAL_RESET_FINISH_REASON`），
       * 但类型联合不承认它、写入处只能 `as LiriEvent` 绕过 ⇒ 契约与事实不符，
       * 穷尽 switch 的消费方也看不见这个取值。
       */
      | 'reset_by_user';
    /** 阶段 A：本轮是否为 yield 让出（与 finishReason='yielded' 同时写入） */
    yielded?: boolean;
    /**
     * TB-16（2026-09-24）：**主循环的终止判定**（`getTerminationReason()` 口径）。
     *
     * 与 `finishReason` **语义不同**：后者描述"provider 最后一次响应"——长程轮正常收尾时
     * 末次响应常带工具调用 ⇒ 报 `tool_use`，易被轨迹/审计误读为"被工具打断"。
     * 仅**工具循环**路径写入；单次回复（无循环）时省略（该字段语义是"主循环为何停下"，不臆造）。
     * 值域镜像 `@modules/query` 的 `TerminationReason`（此处不反向 import 查询层，避免分层倒挂）。
     */
    terminationReason?: string;
    /** 错误信息（finishReason=error 时） */
    error?: string;
    /**
     * R-08（2026-12-06，事故 `session_mxa7h10r0a91d1ba17`）：失败**归因码**。
     *
     * 事故里 turn 1 只有 `finishReason=error`，事件侧无法判断是模型失败、网络失败
     * 还是解析失败 ⇒ 与 `errorMessage` 成对写入（仅失败时出现）。
     */
    errorCode?: string;
    /** R-08：失败详情（与 `errorCode` 成对出现） */
    errorMessage?: string;
    /**
     * P1-3（2026-11-04，《运行态问题排查与修复方案》）：**崩溃恢复合成的 closer**。
     *
     * 应用崩溃留下的未闭合轮次由 `EventLogRepair` 补一条 `turn/end{canceled}`；
     * 它只表达"这条日志到此为止"，**不代表用户真的中断过** ⇒ 前端/投影据此静默，
     * 不再把它当作"该回复已中断"的用户可见状态。
     */
    synthetic?: boolean;
    /**
     * S2-b-1（2026-11-30）：本回合**挂起在哪次调用**（`assistant/tool_call` 的 event seq）。
     *
     * 仅在 `terminationReason = 'awaiting_approval'` 时写入；让回放能区分"回合结束"与
     * "回合挂起在调用 N"（与 `turn/start.resumedFromCallSeq` 配对）。0/缺失 = 未知。
     */
    suspendedAtCallSeq?: number;
  };

  /**
   * 每轮在线质量分（U4，2026-10-06；`.trae/specs/online-quality-evaluation.md`）。
   *
   * **定位 = 离线消费**（梦境/离线聚合按分取"高价值轮"）。当前**不注入任何提示词**
   * ⇒ 尚不构成「模型可见输入」；本事件的价值是**可重建性**（分数口径可回溯）
   * 与**前瞻回注**（若将来回注，按 §1.6 红线走注入登记）。
   *
   * 生产者：空闲期评估器（分片让出，主链零调用）；`evaluatorVersion` 供消费方区分口径
   * —— `score` 是**相对质量分**（完成度/验证器结论/代价），**不是**正确率。
   *
   * 载荷**刻意内联**（不 import 评测域类型）：与 `assistant/doc_workflow` / 工作流 run 记录
   * 同口径 —— 事件载荷是前后端共享的**自包含 schema**，导入实现域类型会让契约随实现漂移。
   */
  'turn/quality': {
    /** 轮次编号（与该轮 `turn/start` / `turn/end` 的 `turn` 同源） */
    turnNumber: number;
    /** 合成分 0..1（**相对分**，非正确率） */
    score: number;
    /** 评分口径版本（`evals/online/weights.ts` 的 `EVALUATOR_VERSION`） */
    evaluatorVersion: string;
    /**
     * 轮次**来源路径**（E-2，2026-10-18）。
     *
     * 由已落事件派生（禁按文案推断，CS02）：`agent` = 无工具调用的纯对话/推理轮；
     * `tool` = 普通工具路径；`subagent` = 该轮调用过子 agent（`agent` 工具）。
     * 口径 = **单轮内最高层级**（既有工具调用又有子 agent ⇒ `subagent`）。
     *
     * ⚠️ 本字段引入前写入的历史事件**缺省** ⇒ 声明为可选，消费方按 `undefined`（= 来源未知）
     * 处理，不得回填猜测值。
     */
    source?: 'agent' | 'tool' | 'subagent';
    /** 各分量（可解释"为何是这个分"） */
    components: {
      /** 完成度：completed=1 / aborted 部分 / error=0 */
      completion: number;
      /** 验证器结论：APPROVE=1 / ESCALATE 偏低 / REJECT=0 / 未知=中点 */
      verdict: number;
      /** 工具反复度：软阈内=1，超出后线性衰减 */
      toolThrash: number;
      /** 代价：时长与出参 token 的软阈衰减 */
      cost: number;
    };
    /** 打分所依据的**结构化信号**（回放可复核，禁按文案推断 —— CS02） */
    signals: {
      status: 'running' | 'completed' | 'error' | 'aborted';
      toolCalls: number;
      durationMs?: number;
      inputTokens: number;
      outputTokens: number;
    };
    /** 是否触发了 LLM 复核 */
    reviewed: boolean;
    /** 未复核的**结构化原因**（禁按文案判定） */
    reviewSkipped?: 'no-model' | 'budget';
    /** LLM 复核结论（复用 `VerifierAgent` 三态产物的**精简视图**） */
    review?: {
      verdict: 'APPROVE' | 'REJECT' | 'ESCALATE';
      confidence: number;
      checkPassRate?: number;
      reason?: string;
    };
  };

  /** 用户输入 */
  'user/message': {
    content: string;
    /** 附件列表（图片、文件等） */
    attachments?: DataAttachment[];
    /** 所属用户消息 id（v1 起，v0 事件无此字段） */
    messageId?: string;
    /** F4（2026-08-25）：被回复消息 id（回复引用，刷新后透传到派生消息） */
    replyToId?: string;
    /**
     * A1 T3（2026-10-05）：**本条用户消息是对哪一问的答复**（`assistant/question.questionId`）。
     *
     * 挂起清单投影（`chat/services/pendingSuspensions.ts`）据此判定"提问是否已被回答"——
     * 是"事件日志可重建挂起态"的**结构化解析标记**（CS02：以 id 配对，不匹配文案）。
     * 非答复型用户消息无此字段。
     */
    questionId?: string;
  };

  /** AI 思考（纯文本，无 RichMediaReference 标签） */
  'assistant/thinking': {
    content: string;
    /** 所属 assistant 消息 id（v1 起） */
    messageId?: string;
  };

  /** AI 正文（纯 markdown，不含 thinking 段） */
  'assistant/text': {
    content: string;
    /** 所属 assistant 消息 id（v1 起） */
    messageId?: string;
    /**
     * O2-4（2026-09-24「会话暴露问题分析与优化方案」§五）：**正文取代标记**。
     *
     * `true` = 本 delta 取代该消息此前已累积的正文（续接/重试轮的首个 delta）。派生层
     * （`EventBasedStreamAggregator` → `deriveConversationBlocks`）据此清空后重建，使
     * **回放/轨迹视图**与落盘 `assistantMessage.content`（后端每轮整体替换）一致 ——
     * 若只修实时流而不落事件，刷新后重复段落会复发（双通道漂移）。
     */
    replace?: boolean;
  };

  /**
   * AI 正文聚合批（F-2，2026-09-02，阶段 A 写放大治理）
   * text 流式 chunk 按 64KB/2s 聚合后落盘，content = 聚合片段。
   * 回放侧（EventMessageDeriver）按 seq 顺序展开，语义与逐条 assistant/text 一致。
   */
  'assistant/text-batch': {
    content: string;
    /** 所属 assistant 消息 id（v1 起） */
    messageId?: string;
  };

  /** 工具调用开始 */
  'assistant/tool_call': {
    /** 工具调用 ID（与 tool/result 配对） */
    toolCallId: string;
    /** 工具名 */
    name: string;
    /** 工具参数（已解析的对象，非 JSON 字符串） */
    args: unknown;
    /** 所属 assistant 消息 id（v1 起） */
    messageId?: string;
    /** callSeq 持久化（= 本事件将获得的 seq，tailSeq+1 预分配；A1） */
    callSeq?: number;
  };

  /** 工具结果（引用 assistant/tool_call 的 seq） */
  'tool/result': {
    /** 对应的 assistant/tool_call 事件的 seq */
    callSeq: number;
    /** 工具调用 ID（与 assistant/tool_call 配对） */
    toolCallId: string;
    /**
     * 工具名（2026-12-05）：从 tool 消息 metadata 透传。
     *
     * 为什么需要：`tool/result` 原先只能靠 `toolCallId` 回连 `assistant/tool_call`
     * 才能知道工具名；事件被重放/裁剪或跨文件时回连失败 ⇒ 诊断侧只能记成 `unknown`。
     */
    toolName?: string;
    /** 工具返回结果 */
    result: string;
    /** 是否为错误结果 */
    isError?: boolean;
    /**
     * 失败分类（P2-3，2026-10-27）：`permission_denied` / `safety_blocked` /
     * `env_unavailable` / `tool_error`。
     *
     * 为什么必须落盘：分类原本只活在内存 `ToolResultEntry` 里 ⇒ 重启后"为什么失败"
     * 无从判断（续跑短路 LRO-13、误调用率口径都要读它）。缺省 = 未分类。
     */
    failureKind?: ToolFailureKind;
    /** 工具结果附带的图片引用（文件路径 + 元信息；不内联 base64） */
    images?: ToolResultImage[];
    /** 归属的 assistant 消息 id（v1 起，= metadata.parentMessageId 回退 parentUuid；A2） */
    messageId?: string;
  };

  /** 工具调用未完成终态（B-2，2026-08-23：被放弃/循环中止的工具无 result，补发取消终态） */
  'tool/canceled': {
    /** 对应的 assistant/tool_call 事件的 seq */
    callSeq: number;
    /** 工具调用 ID（与 assistant/tool_call 配对） */
    toolCallId: string;
    /** 取消原因（工具循环结束/中止/交互中断等） */
    reason?: string;
    /** 归属的 assistant 消息 id */
    messageId?: string;
  };

  /** 上下文压缩状态（独立 seq，不混进 blocks） */
  'context/compaction': {
    /**
     * 压缩阶段。
     *
     * S4/B3（2026-11-30）：新增 `'truncated'` —— 压缩未能把上下文压到窗口内、
     * 必须**丢弃消息**时落此阶段（此前只打 `logger.debug('截断消息')`，用户/模型均不可感知）。
     * 语义：不是"压缩成功"，而是"发生了有损丢弃"，载荷必须带 `droppedMessages` /
     * `beforeTokens` / `afterTokens` / `truncateReason`。
     */
    phase: 'start' | 'compacting' | 'done' | 'failed' | 'truncated';
    /**
     * 压缩**前** token 数。**口径按 `phase` 分列**（D-245，2026-10-07 发现 / 2026-10-08 方案 B 修复）：
     *
     * - `phase:'done'`：= `estimateMessagesTokens(压缩前消息)`（**内容口径**），与 `afterTokens`
     *   **同源可比**，可安全相减（事件"减少比例" / 状态块"节省 N%"均基于此对）；
     * - `phase:'failed'`：= `unifiedTracker.checkBeforeRequest` 的 **触发水位快照**
     *  （`(尾截断输入 + 输出预估) × 校准因子`），**不是**内容量；该分支**不写** `afterTokens`
     *   （压缩未写回，任何"压缩后"度量在语义上都不存在）⇒ 无相减，口径不影响展示。
     *
     * ⚠️ 两者**不可跨 phase 直接比较**（口径不同）。
     *
     * `phase:'truncated'`：= 截断**前** `estimateMessagesTokens(消息)`，与 `afterTokens`
     * **同一估值器**（内容口径）⇒ 可直接看差值；`droppedMessages` 为丢弃条数。
     */
    beforeTokens?: number;
    /**
     * 压缩**后** token 数（**仅 `phase:'done'`** 有效）：= `estimateMessagesTokens(压缩后消息)`，
     * 与同 phase 的 `beforeTokens` **同一函数、同一口径** ⇒ 可相减求减少比例。
     * `phase:'failed'` **不写本键**（见 `beforeTokens`）。
     */
    afterTokens?: number;
    /** S4/B3：本次实际**丢弃**的消息条数（仅 `phase:'truncated'`）。 */
    droppedMessages?: number;
    /**
     * S4/B3：截断归因（仅 `phase:'truncated'`）。
     *
     * - `post_compaction_overflow`：压缩已 applied，但压后仍超窗口；
     * - `forced_compaction_ineffective`：context-overflow 强触发压缩仍无效；
     * - `compaction_not_applied`：压缩被跳过 / 未生效；
     * - `compaction_exception`：压缩抛异常，降级截断；
     * - `presend_estimate` / `presend_precise`：发送前估算截断 / llama.cpp 精确截断。
     */
    truncateReason?:
      | 'post_compaction_overflow'
      | 'forced_compaction_ineffective'
      | 'compaction_not_applied'
      | 'compaction_exception'
      | 'presend_estimate'
      | 'presend_precise'
      /**
       * 2026-12-06（INV-EC-B3）：发送前"历史污染清洗"丢弃空 assistant ——
       * 与窗口截断不同来源，必须可区分（真机 `session_mxaxhbevc6e723c708` 一次丢 61 条）。
       */
      | 'history_sanitize';
    /**
     * 2026-12-06：`truncateReason='history_sanitize'` 的**丢弃样本**（前 N 条）。
     *
     * 只记形态与下标，不含正文；用于事后定位"这些空 assistant 从哪来"。
     */
    droppedSamples?: Array<{
      index: number;
      contentType: 'empty-string' | 'null' | 'undefined';
      hasToolCalls: boolean;
    }>;
    /** 阶段说明 */
    message?: string;
    /**
     * O3-1（2026-09-24「会话暴露问题分析与优化方案」§五）：`phase:'failed'` 的**归因（机器可读）**。
     *
     * 此前失败只有一个合并文案"Tier1/2/3 未降体积**或**异常" ⇒ 事件溯源无法区分
     * "压不动"（`no_effect`）与"压缩异常"（`exception`，来自 `CompactionOutcome.failure.reason`
     * 的结构化归因，禁止按文案判别 —— CS02）。
     */
    reason?: 'exception' | 'no_effect';
    /** 异常路径的原始错误信息（诊断用；`reason==='exception'` 时存在） */
    failureMessage?: string;
    /**
     * S4/B2（2026-11-30）：压缩**连续 no_effect 次数**（仅 `phase:'failed'` 且
     * `reason:'no_effect'` 的"达阈值告知"事件携带）—— 供"次数 ↔ 是否截断"对账。
     */
    noEffectCount?: number;
    /** T-A（2026-08-23）：被压缩消息的事件 seq 区间（startSeq → endSeq，含端点）。
     *  压缩语义 = 区间内全部消息替换为 summary；summary 消息不写 events（本事件即其事件表示）。 */
    compactedRange?: { startSeq: number; endSeq: number };
    /** 压缩后 summary 文本（与投影写入的 summary 同一份，供派生器合成 summary 消息） */
    summary?: string;
    /**
     * B20/P1-A（2026-12-15）：`phase:'done'` 且无任何摘要（LLM 与确定性提取均为空）时为 true。
     * 消费方据此不把空摘要当作可注入的压缩产物；禁止再写无标记的空摘要。
     */
    summaryEmpty?: boolean;
    /** 投影 summary 消息的真实 id（派生器合成 summary 消息时复用，T-D 对账跳过其 lastEventSeq 比对） */
    summaryMessageId?: string;
    /** P1-2（2026-08-27）：摘要调用信封（model/usage/structured，使本次摘要请求可从事件重建） */
    summaryEnvelope?: {
      model: string;
      maxTokens?: number;
      usage?: {
        promptTokens?: number;
        completionTokens?: number;
        totalTokens?: number;
      };
      structured: boolean;
    };
    /**
     * P0-2（2026-12-28 / issue #1817）：压缩触发来源（仅模型主动请求时写 `'model'`；
     * 阈值自动压缩 / 手动 `/compact` 等缺省不写，保持既有事件形状不变）。
     */
    requestedBy?: 'model';
  };

  /** 压缩后的摘要 */
  'context/summary': {
    /** 摘要内容 */
    summary: string;
    /** 被压缩掉的原始事件 seq 列表 */
    compactedSeqs: number[];
  };

  /**
   * Steering 注入（2026-10-08，架构治理 P1 · §1.6 红线审计修复）。
   *
   * `[STEERING]` 正文被 push 为 `role:'user'` 消息进入模型对话上下文 ⇒ **模型可见输入**，
   * 按 §1.6「模型可见 ⇔ 已落盘」必须先落事件再注入（修复前只落 logger）。
   * 与 `validation/injected` / `goal/injected` 同口径：`text` 为**注入正文**，
   * `[STEERING] ` 前缀由片段类型（`kind:'steering'`）渲染，故事件内**不含**前缀。
   */
  'context/steering': {
    /** 注入正文（**不含** `[STEERING] ` 前缀） */
    text: string;
    /** 来源：谁把这段指令插进了模型上下文 */
    source: SteeringSource;
    /** #2908：严重度（向后兼容可选；缺省按来源推导） */
    severity?: SteeringSeverity;
    /** #2908：自证伪条件，满足时可判定该提示为误报 */
    falsifyCondition?: string;
  };

  /**
   * 每轮上下文计量表（2026-12-28，P0-1 / issue #1816；log-only 不入消息 surface）。
   *
   * `[METER] …` 行在工具循环的 `beforeReasoning` 被追加为 `role:'user'` 消息进入模型上下文
   * （模型可见输入）⇒ 按 §1.6「模型可见 ⇔ 已落盘」必须先落本事件再注入。
   * `text` 为**实际注入的整行原文（含 `[METER] ` 前缀）**，其余字段是构造该行的数值快照
   * （缺失项省略，不写占位值）。
   */
  'context/meter': {
    /** 轮次（工具轮序号：该轮已完成工具结果、即将进行下一次模型调用） */
    turn: number;
    /** 本轮请求的上下文占用 tokens */
    contextTokens?: number;
    /** 模型上下文窗口 tokens */
    contextWindow?: number;
    /** 会话累计输入 tokens */
    inputTokens?: number;
    /** 会话累计缓存读命中 tokens */
    cachedTokens?: number;
    /** 会话累计输出 tokens */
    outputTokens?: number;
    /** 会话累计估算成本 USD（`costStatus==='unknown'` 时不注入） */
    costUsd?: number;
    /** 成本口径（unknown 时省略 `$` 段） */
    costStatus?: 'unknown' | 'estimated' | 'actual';
    /** 自本轮循环启动以来的墙钟耗时 ms */
    elapsedMs?: number;
    /** 实际注入的整行原文（含 `[METER] ` 前缀），用于逐字重建 */
    text: string;
  };

  /**
   * 工具结果图片省略决策（2026-12-19，P1-3；log-only 不入消息 surface）。
   *
   * 预算（单次请求 ≤4 张 / ≤8MB）按最新优先分配，较旧的图片被省略并在模型可见文本中
   * 注入占位说明；本事件把该次省略决策（含省略原因）持久化，供回放/审计重建
   * 「模型当时看到了哪些图片、哪些被省略」。
   */
  'context/image-offload': {
    /** 协议：anthropic / openai */
    protocol: string;
    /** 解析后的模型名（DB modelId） */
    resolvedModel?: string;
    /** 本次实际附带的图片数 */
    attached: number;
    /** 被省略的图片（路径 + 原因码） */
    omitted: Array<{ path: string; reason: string }>;
  };

  /**
   * 会话远期摘要（D-1，2026-09-02，v4 §8）：projection 压缩产物事件化落盘。
   * 摘要也是轨迹的一部分——与 M1 事件溯源闭环（seq 单调/损坏恢复/快照一致性
   * 均沿用）；后续摘要索引/检索以本事件为读取视图，无第二真相源。
   */
  'session/summary': {
    /** 摘要正文 */
    content: string;
    /**
     * 摘要来源：`extractive` = 压缩时确定性提取（路径/命令，无 LLM）；
     * 缺省 = LLM 摘要（Tier3）。
     */
    summaryKind?: 'llm' | 'extractive';
    /** 检索关键词（轻量词频提取，供索引读取视图筛选） */
    keywords?: string[];
    /** 投影 summary 消息的真实 id（与 context/compaction done 对齐） */
    summaryMessageId?: string;
    /** 被折叠事件区间（对齐 context/compaction done.compactedRange） */
    compactedRange?: { startSeq: number; endSeq: number };
    /** 被折叠的源消息事件 seq（对齐 context/compaction done.sourceEventSeqs） */
    sourceEventSeqs?: number[];
  };

  /**
   * TR-12-B（2026-09-22）：模型输入快照 —— 记录**本轮请求实际携带**的工具清单与
   * 系统提示词分段，使"模型当时看到了什么"可从事件重建（§1.6 红线，v7.12.0）。
   *
   * 引用式去重：内容未变的单元只写 `refSeq`/`toolsRefSeq` 指向同会话内更早的
   * 全量事件 —— 避免每轮重复落 ~53KB 工具清单 + ~7KB 提示词
   * （见 `.trae/specs/model-input-snapshot-events.md`）。
   *
   * 注：引用语义与信封级 `sourceEventSeqs`（"由哪些事件**合成**"）不同，
   * 故用**载荷内独立字段**表达"内容**相同**"，避免既有派生器误判（Spec D2）。
   */
  'context/model-input': {
    /** 工具清单快照（内容未变时省略，用 toolsRefSeq 引用） */
    tools?: {
      /** 规范化 JSON 的 hashContent() */
      hash: string;
      /** 工具数量（读端校验/展示用） */
      count: number;
      /** 全量 schema（首次或内容变更时） */
      schemas?: unknown[];
    };
    /** 指向同会话内 hash 相同的更早事件 seq（内容未变时） */
    toolsRefSeq?: number;
    /** 系统提示词逐段快照（粒度 = 既有 SystemPromptSection.name） */
    sections?: Array<{
      name: string;
      hash: string;
      /** 全量正文（首次或该段内容变更时） */
      content?: string;
      /** 指向同会话内该段内容相同的更早事件 seq */
      refSeq?: number;
    }>;
    /** 组装模式（对齐 PromptMode） */
    mode?: string;
    /**
     * 本轮**模型名**（T-②04，2026-10-02）：组装该轮模型输入所依据的模型，与
     * `ModelRouter.resolve(<route>)` **同源** ⇒ 与"实际请求发给谁"一致
     * （对齐系统提示词 isLocal 判定链路）。未解析出模型时**省略**（不写占位）。
     */
    model?: string;
    /** 该模型经由的**路由键**（`ModelRouter.resolve` 的 taskType，如 `'default'`）；仅在有 `model` 时有意义 */
    route?: string;
    /** 既有 SystemPromptReport 的聚合值（复用，不重算） */
    tokens?: { stable: number; dynamic: number };
  };

  /** 错误（含 module/action/errorCode） */
  'system/error': {
    /** 模块名（命名约定：<大模块>:<子模块>） */
    module: string;
    /** 动作名 */
    action: string;
    /** 错误信息 */
    error: string;
    /** 错误码（AppError 的 errorCode） */
    errorCode?: string;
    /** 堆栈信息 */
    stack?: string;
  };

  /** 警告 */
  'system/warning': {
    module: string;
    message: string;
  };

  /** 信息 */
  'system/info': {
    module: string;
    message: string;
  };

  /** 性能指标（TTFT/throughput/tokens） */
  'metric/timing': {
    /**
     * **首块（字节）延迟** ms（端到端：本轮请求发起 → 收到第一个流块，**含准备阶段**）。
     *
     * 口径如实：这是 **TTFB**（Time To First Byte），**不等于**纯模型生成延迟。
     * 生产者：`streamMessageFlow`（`if (!streamHadError)` 分支 ⇒ 每次**成功**的 API 调用一条）。
     */
    ttfb?: number;
    /**
     * **首个内容 token 延迟** ms（端到端：本轮请求发起 → 首个产出可见内容的 chunk，
     * **含准备阶段与解析/擦洗开销**）。
     *
     * 判据：正文 chunk 经 `thinkScrubber` 擦洗后**非空**，或 thinking chunk **有内容**；
     * **纯 tool_call 响应无内容 chunk ⇒ 该字段缺省不写**（不拿 `ttfb` 冒充）。
     * 口径如实：**仍不等于** provider 侧的纯模型首 token 延迟（见 TR-20）。
     */
    ttft?: number;
    /** token 数（总） */
    tokens?: number;
    /** 持续时间 ms */
    duration?: number;
    /** 阶段标识（`request` = 请求级用量；`assistant` = 回合级耗时） */
    stage?: string;
    // ── TR-12-A（2026-09-22）：请求级用量分桶 ──
    // 数据来源：provider 返回的原始 usage（`ChatManager.recordChatResponseUsage` 的入参）
    /** 输入 tokens（服务端报告值） */
    inputTokens?: number;
    /** 输出 tokens（服务端报告值） */
    outputTokens?: number;
    /** 缓存读命中的 tokens（三级回退提取，见 `UsageExtractor.extractCacheTokens`） */
    cacheReadTokens?: number;
    /** 缓存写入 tokens */
    cacheCreationTokens?: number;
    // ── P2-2（2026-09-23）：请求边界配对键 ──
    /**
     * 所属请求标识 = 同请求 `request/start` 事件的 `seq`（见 `chat/services/requestBoundary.ts`）。
     *
     * **可选**（向后兼容）：旧事件 / 拿不到 requestId 的写入路径**不写**该字段 ⇒
     * 读端如实视为"无可配对区间"，**不造值**（见 `client/src/stores/chat/deriveRequestSpans.ts`）。
     */
    requestId?: number;
  };

  /** 通道连接 */
  'channel/connect': {
    channelType: string;
    channelId: string;
  };

  /** 通道断开 */
  'channel/disconnect': {
    channelType: string;
    channelId: string;
    reason?: string;
  };

  /** 通道入站消息 */
  'channel/message': {
    channelType: string;
    /** 原始消息（不同通道格式不同） */
    raw: unknown;
  };

  /**
   * 请求开始（P2-2，2026-09-23）
   *
   * **配对键就在本事件上**：`requestId` = 本事件被分配的 `seq`（写入端 append 后回填，
   * 见 `chat/services/requestBoundary.ts`）⇒ 载荷内**不带** requestId，避免自引用与两份真值。
   *
   * D2'（v0.2 裁决）：**不复用 `data.callSeq`** —— `callSeq` 归 `tool/result ↔ tool_call`
   * 的配对使用（`EventLogStorage.append` 在调用方未指定时把它填成**事件自身的 seq**，
   * 见 `session/storage/EventLogStorage.ts` 的 A1 闭环），语义不同、不可挪用。
   */
  'request/start': {
    /** 所属回合（turn 编号）。请求发出时 turn 尚未分配（如首轮）⇒ 缺省，不猜。 */
    turn?: number;
    /** 模型标识（便于按模型分组读数） */
    model?: string;
    /** 请求来源：普通对话请求 / compaction 摘要请求（两者**共用同一编号序列**） */
    reason?: 'chat' | 'compaction';
  };

  /**
   * 请求结束（L3「尝试收口契约」，2026-12-12）
   *
   * **每条 `request/start` 必落一条本事件**（成功 / 重试 / 降级 / 收口 / 失败 / 中止一律落）：
   * `outcome` 是"这次尝试为什么结束"的**唯一结构化归因**，与判定分支同源
   * （`planRetryStep` / `tryDegradeContext` / 中止判定），读端不得按 `assistant/status` 文案反推。
   *
   * 与既有事件的分工（**互不替代**）：
   * - `request/start`：尝试**开始**（配对键 requestId 由它分配）；
   * - `metric/timing`：**用量/延迟**（同一请求可多条，字段能拿才写）；
   * - `request/end`：**结局**（每条 start 一条；`outcome` 必写）。
   */
  'request/end': {
    /** 结局归因（枚举见 {@link REQUEST_END_OUTCOMES}，必写） */
    outcome: RequestEndOutcome;
    /** 所属请求标识（= 同请求 `request/start` 的 seq）；start 落盘失败 ⇒ 缺省，不硬凑 */
    requestId?: number;
    /** 所属回合（能拿才写） */
    turn?: number;
    /** provider 原始 `stop_reason`（能拿才写；**不替代** `outcome`） */
    stopReason?: string;
    /** 本次尝试墙钟耗时 ms（能拿才写） */
    durationMs?: number;
  };

  // ─── 目标（Goal）生命周期事件族（B2-2，2026-09-23） ───

  /**
   * 目标创建。
   *
   * 落点：`POST /v1/goals` 创建成功后（`goal-routes`）。
   * **无归属会话（`sessionId` 缺省）⇒ 不落盘** —— 本事件是**会话事件**，
   * 无 `sessionId` 便无处可落（不硬凑）。
   */
  'goal/created': {
    goalId: string;
    objective: string;
    sessionId?: string;
    tokenBudget?: number;
  };

  /**
   * 目标字段变更（objective / tokenBudget / 归属批次）。
   *
   * ⚠️ 当前**无生产者**：目标变更入口 `PATCH /v1/goals/{id}` 属缺口 X4（本批未做）。
   * 本类型按 Spec §4.1 先登记（§1.6 三处同步），待 X4 落地后由策略层落盘。
   */
  'goal/updated': {
    goalId: string;
    /** 本次**真实变更**的字段（只列变更项，不做全量覆盖） */
    changes: {
      objective?: string;
      tokenBudget?: number;
      runId?: string;
    };
    reason: TaskGoalUpdateReason;
  };

  /**
   * 目标**状态迁移**。
   *
   * 用 1 个事件 + `to` 字段表达全部迁移（`completed` / `blocked` / `budget_limited` /
   * `failed` / `cancelled`），**不**为每个状态拆独立事件类型 —— 后者会让同一事实
   * （"目标状态变了"）在事件层被重复表达（Spec §4.1 设计口径 / CS01）。
   *
   * `reason` 是"为何停下"的**机器可读**唯一答案（禁止按文案/objective 文本推断，CS02）。
   */
  'goal/status_changed': {
    goalId: string;
    from: TaskGoalStatus;
    to: TaskGoalStatus;
    /** 迁移原因码（见 `TaskGoalUpdateReason`） */
    reason: TaskGoalUpdateReason;
    /** 迁移**后**的累计用量（如实读库，不猜） */
    tokensUsed: number;
    tokenBudget?: number;
    noProgressStreak?: number;
  };

  /**
   * 目标指令**注入模型**（§1.6「模型可见 ⇔ 已落盘」红线的落点，缺口 X2）。
   *
   * 进模型的每条目标指令（批次 tool result 里的预算收尾/停滞停止、idle 续接的 user 消息）
   * 都必须落一条本事件，且 `text` 是**实际注入的原文** —— 这样"模型当时看到了什么"
   * 才可由事件日志**逐字重建**（而非只能看到"发过一条指令"这一事实）。
   *
   * 载荷**只放该注入点的原文与必要标识**，不做提示词全文归档：
   * 目标指令是按模板渲染的**短指令**（4 条模板均 < 400 字符），非大段 prompt。
   */
  'goal/injected': {
    goalId: string;
    /** 注入的目标指令类别（与 `GOAL_TEMPLATES` / `CONTINUATION_TEMPLATES` 的键同源） */
    templateKind: GoalTemplateKind;
    /**
     * 注入通道：批次 tool result / 会话 user 消息 / **主会话 steering**（X8，2026-09-23）。
     *
     * `'steering'` = 经 steering 队列（`ReActToolLoop` / `TAORLoop` 的 `steeringQueue`）
     * 在**下一轮请求前**注入的收尾指令。通道前缀（`[STEERING] ` / `[steering]`）由**通道
     * 自身**拼装（与 `[SYSTEM] ` 前缀同口径，Spec §5.3.1 #4）⇒ `text` 仍只记模板正文。
     */
    channel: 'tool_result' | 'user_message' | 'steering';
    /** **注入正文的完整文本**（§1.6：模型看到了什么必须可重建） */
    text: string;
  };

  /**
   * 目标**偏差**（T-②02，2026-10-03；`.trae/specs/goal-metrics-closure.md` §3.2 选项 1）。
   *
   * 语义：PDCA 终态收口时，按 `goal_metrics` 的 **turn 预算消耗速率**
   * （`actual / expected`）判定越过既有阈值（`UNIFIED_THRESHOLDS`）⇒ 如实落一条。
   * 与 `goal/status_changed` **互不混用** —— 偏差**不**代表状态迁移（本事件不改状态机）。
   *
   * 阈值**零新增常量**：`warning = ratio ≥ WARNING(0.75)`、`critical = ratio ≥ CRITICAL(0.92)`。
   */
  'goal/deviation': {
    /**
     * 偏差维度（B3，2026-12-06）：
     * - `turn_budget`：turn 预算消耗速率（T-②02 既有维度）；
     * - `review_quality`：评审质量（失败率 = 1 - 通过率）。
     * 缺省 = `turn_budget`（历史落盘无该字段）。
     */
    kind?: 'turn_budget' | 'review_quality';
    /** 目标标识（PDCA 口径 = `taskId`，与 `goal_metrics.goal_id` 同源） */
    goalId: string;
    /** 阶段标识（`goal_metrics.stage_id`，如 `pdca_completed` / `pdca_aborted`） */
    stage: string;
    /** turn_budget：该阶段的 turn 预算（`goal_metrics.max_turns`） */
    expected?: number;
    /** turn_budget：实际消耗的 turn（`goal_metrics.total_turns`） */
    actual?: number;
    /** turn_budget：消耗速率 `actual / expected`（> 1 表示超预算） */
    ratio?: number;
    /** review_quality：该 stage 的平均评审通过率 0..1（`review_pass_rate`） */
    passRate?: number;
    /** review_quality：失败率 = `1 - passRate` */
    failureRate?: number;
    /** 严重度（复用既有预算阈值分层，机器可读，禁止按文案判定） */
    severity: GoalDeviationSeverity;
  };

  /**
   * 输出校验回喂（P1-1②，2026-09-28；§1.6「模型可见 ⇔ 已落盘」红线的又一落点）。
   *
   * 终稿未通过**服务端结构预检**时回喂给模型的修正指令，同样进模型输入 ⇒ 必须落事件，
   * 且 `text` 是**实际注入的原文**。与 `goal/injected` 同口径：载荷只记原文与必要标识，
   * **不含通道前缀**（前缀由通道/片段类型拼装）。
   */
  'validation/injected': {
    /** 校验器类别（mermaid 结构预检 / R5 结论-证据绑定；新增校验器在此加值，不新增事件类型） */
    kind: 'mermaid' | 'evidence';
    /**
     * 未通过的结构性问题（结构化可判定，不依赖日志文本）。
     * 形状与 `@modules/utils/mermaidLint` 的 `MermaidLintIssue` **同源**（单一事实来源）；
     * `kind='evidence'` 时为 `[]`（非结构缺陷，是缺失可追溯依据）。
     */
    issues: MermaidLintIssue[];
    /** 回喂通道：经循环内 steering 队列在**下一轮请求前**注入 */
    channel: 'steering';
    /** 注入的完整正文（不含 `[STEERING] ` 前缀 —— 前缀由 `kind:'steering'` 片段给出） */
    text: string;
  };

  /**
   * 输出护栏**改写审计**（P26-2 **P4**，2026-10-07）。
   *
   * **为什么需要**：护栏命中后调用方以安全替代文本 `updateMessageBlocks` **替换**已流出正文
   * ⇒ 历史消息与模型上下文**永久**变为打码文本；若原文**无独立留痕**，则"这次改写是否误伤"
   * （P1/P2/P5 的 FP 排查）与"当时模型到底说了什么"（§1.6 可重建精神）**都无法回答**。
   *
   * **隐私取舍（用户裁定 2026-10-07）**：**默认只记元数据**（动作 / 护栏名 / 原文长度 /
   * 原文 SHA-256）—— 可审计"发生过改写"并可对同一原文去重比对，但**不把刚打码的内容再落盘**；
   * 仅当 `OUTPUT_GUARD_KEEP_ORIGINAL=true` 时才附 `originalText`（**显式 opt-in**）。
   *
   * log-only：**不入消息 surface**（与 `session/title`、`agent/recovery` 同口径）。
   */
  'validation/output_guard_applied': {
    /** 护栏处置动作（与 `OutputGuardNoticeAction` 同源口径） */
    action: 'blocked' | 'redacted';
    /** 被打码/阻断的助手消息 id（便于与消息面互证） */
    messageId: string;
    /** 命中的护栏名（诊断用；**不含**命中片段本身） */
    guards: string[];
    /** 护栏**前**原文字符数 */
    originalLength: number;
    /** 护栏**前**原文的 SHA-256（hex）—— 可在不含明文的前提下比对/去重 */
    originalSha256: string;
    /**
     * 护栏**前**原文（**仅 `OUTPUT_GUARD_KEEP_ORIGINAL=true` 时存在**）。
     * ⚠️ 含**未打码**内容 ⇒ 默认不落盘；开启即表示接受"敏感内容落入本地事件日志"。
     */
    originalText?: string;
  };

  // ─── 子代理恢复通路审计（B4-1，2026-09-23） ───

  /**
   * 恢复通路审计事件（**可回放**，方案 §5-B4-1）。
   *
   * 承载恢复通路的三个可判定节点：**认领**（`claim`，同步 CAS 独占）→
   * **恢复**（`resume`，恢复执行器调用并被记账）→ **放弃**（`abandon`，恢复失败/抛错作废等待）。
   *
   * 为什么是"一个事件 + `action` 字段"而非三个事件类型：
   * 三者是**同一事实**（一次恢复）的三个阶段，拆成三个类型会让同一轨迹在事件层被割裂
   * （对齐 `goal/status_changed` 用 `to` 表达全部迁移的既有裁决）。
   *
   * 归属会话与时间由**事件信封**给出（`LiriEvent.sessionId` / `.time` / `.seq`）——
   * 载荷不重复承载 ⇒ 按 `seq` 升序读出即可重建"这次恢复发生了什么"（有结构化字段可判定，
   * 不依赖日志文本）。log-only：不入消息 surface（与 `session/title` 同口径）。
   */
  'agent/recovery': {
    /** 动作：认领 / 恢复 / 放弃 */
    action: 'claim' | 'resume' | 'abandon';
    /**
     * 本次动作的结果（枚举，禁止按文案判定状态，CS02）：
     * - `claimed`：认领成功（同步 CAS 独占）；
     * - `resumed`：恢复执行器调用成功**且**等待登记已被记账（`resolve` 返回 true）；
     * - `abandoned`：等待登记被作废（恢复失败 / 抛错）；
     * - `failed`：动作未达成目标（如"已触发恢复但未真正记账"）。
     */
    outcome: 'claimed' | 'resumed' | 'abandoned' | 'failed';
    /** 该 yield 所属 turn（登记时补全；认领路径通常可得） */
    turn?: number;
    /** 该轮 `sessions_yield` 的 toolCallId（被恢复等待对象的身份） */
    toolCallId?: string;
    /** 是否来自**回放投递**（O8 `restored` 标记；运行期投递缺省） */
    restored?: boolean;
    /** 未达成的**原因**（`outcome` 为 `failed` / `abandoned` 时给出；如 `not_recorded` 或错误文本） */
    error?: string;
  };

  /** 会话开始 */
  'session/start': {
    startedAt: number;
    modelId?: string;
  };

  /** 会话结束 */
  'session/end': {
    endedAt: number;
    reason?: string;
  };

  /**
   * 自唤醒续跑审计（T-⑥12，2026-10-03，log-only 不入消息 surface）。
   *
   * 触发源：`SelfWakeService.fire()`（`sleep_for` / `sleep_until` / `wake_on_job` / `wake_on_event`
   * 到点）。唤醒→续跑是**系统自动发起**、非用户触发；修复前各可判定节点**只有 logger 文本**，
   * 崩溃后"这次自动唤醒到底发生了什么"无法从持久层按序重建 —— 与 `agent/recovery`（B4-1）
   * 同一立项理由（`YieldRecoveryAudit.ts` 同款注入式 sink 装配）。
   *
   * 归属会话与时间由**事件信封**给出（`LiriEvent.sessionId` / `.time` / `.seq`）——载荷不重复承载；
   * 按 `seq` 升序读出即可重建轨迹（字段结构化可判定，不依赖日志文本，CS02）。
   */
  'session/wake': {
    /** 唤醒条目 id（`WakeEntry.id`，可回查 `WakeStore`） */
    wakeId: string;
    /**
     * 唤醒类别（取值与 `WakeKind` 同源）：
     * `timer`=定时 / `completion`=后台任务完成 / `event`=connector 事件。
     */
    kind: 'timer' | 'completion' | 'event';
    /** 登记时的任务键（`WakeEntry.taskId`） */
    taskId?: string;
    /**
     * 本次唤醒走到的节点（枚举，禁按文案判定，CS02）：
     * - `resumed`：续跑执行器返回成功（会话已继续）；
     * - `resume_failed`：执行器返回失败（会话未继续，`error` 给原因）；
     * - `handler_absent`：未装配续跑执行器（"发出但无人接"，可观测的降级）。
     *
     * 注：`wakeId` 反查不到条目（陈旧/已清理）时**无法**落本事件——事件信封的
     * `sessionId` 必填，而该分支拿不到 `sessionId`，故仍只有日志。
     */
    outcome: 'resumed' | 'resume_failed' | 'handler_absent';
    /** `outcome='resume_failed'` 时的失败原因 */
    error?: string;
  };

  /**
   * 会话标题快照（D5，2026-08-24，log-only 不入消息 surface）
   *
   * 对齐 deepseek-harness `session/title`：latest-wins 标题事件，
   * 供回放/审计读取历史标题变更轨迹。运行时读取仍走 metadata.titleStage
   * 快照（性能），本事件为事件溯源完整性的补充。
   */
  /**
   * 经验**自动演化**落盘审计（T-②06，2026-10-03；log-only，不入消息 surface）。
   *
   * 由失败/评审样本演化出的产物被写入时落一条 —— 与 `agent/recovery` / `session/wake`
   * 同口径：它记录"**产物何时被自动改写**"这一可判定节点（此前只有 logger 文本）。
   * 覆盖层正文本身的模型可见性由 `context/model-input` 的 sections 快照承担（§1.6 红线）。
   */
  'evolution/applied': {
    /** 产物形态：提示覆盖层 / 技能侧车 */
    scope: 'prompt' | 'skill';
    /** 技能名（`scope='skill'` 时给出；`scope='prompt'` 缺省） */
    target?: string;
    /** 本次演化依据的**失败样本数**（如实计数，不臆造） */
    sampleCount: number;
    /** 落盘正文字节数 */
    bytes: number;
  };

  'session/title': {
    /** 标准化后的标题文本 */
    title: string;
    /** 标题来源：占位（preliminary）/ AI 精化（final）/ 用户手动（manual） */
    source: 'preliminary' | 'final' | 'manual';
    /** 2026-12-25（对标 DSH session-title）：生成该标题所依据的消息事件 seq（未知省略） */
    messageSeqs?: number[];
    /** 生成标题时使用的模型名（未知/手动改名为省略，不造值） */
    model?: string;
    /** 生成标题时使用的 provider（未知省略） */
    providerId?: string;
    /** 路由键（若元数据有记录则透传） */
    route?: string;
  };

  /**
   * 会话工作目录变更（2026-12-05，方案 `会话工作目录显示与修改-方案.md` §5.3）。
   *
   * 为什么需要：工具 cwd 与系统提示的 git / AGENTS.md / 项目信息都跟随该目录；
   * 用户改目录后，模型可见输入的基准发生变化 ⇒ 必须能从持久层重建（log-only，不入消息 surface）。
   */
  'session/workspace_changed': {
    /** 显式写入的会话工作区；`null` = 清除会话覆盖（回落到项目目录 / 平台兜底） */
    workspacePath: string | null;
    /** 变更后的生效来源 */
    source: 'session' | 'project' | 'bare-default';
    /** 变更后的生效 cwd（与工具面同一解析结果） */
    effectiveCwd: string;
  };

  /**
   * 审批「调用级挂起」快照的生命周期审计（S2-b-1，2026-11-30；log-only，不入消息 surface）。
   *
   * 立项理由 = **可观测**：快照是进程内的优化面，"存了没有 / 命中没有 / 为什么没命中"
   * 此前只有 logger 文本 ⇒ 真机对照（开关开/关）无法从持久层按序重建。
   *
   * §1.6 边界：本事件**只落哈希与条数**，不落输入全文（全文仍由 `context/model-input`
   * 的 sections 快照承担）。`expired`（TTL/LRU 淘汰）当前只有 logger，未落本事件。
   */
  /**
   * 消息读时投影覆盖快照（2026-12-23，W4 事件化投影；log-only，不入消息 surface）。
   *
   * 旧实现把删除墓碑/编辑覆盖存在 `session.json` metadata；本事件把**最新完整快照**
   * 追加进事件日志，使删除/编辑语义也能仅凭事件重建（metadata 字段保留为兼容桥）。
   */
  'session/message_projection': {
    /** 已删除消息的闭区间墓碑（endSeq=null 表示到末尾） */
    deletedMessageRanges: Array<{ startSeq: number; endSeq: number | null }>;
    /** 消息级读时覆盖（正文 + 需隐藏的块 id + 陈旧审批标记清理） */
    messageOverrides: Record<
      string,
      {
        content?: string;
        hiddenBlockIds?: string[];
        clearAwaitingApprovalTurnMarker?: boolean;
      }
    >;
  };

  'session/suspension': {
    /**
     * 生命周期阶段：
     * - `suspended`（L5，2026-12-12）：**挂起标记本身** —— 本回合在等用户操作，
     *   因此**不写** `turn/end`（真·跨挂起回合）；回放据此把该轮判为"挂起中"而非"已结束"；
     * - `resumed`：续跑开始（同一 `turn` 继续执行，不新开 `turn/start`）；
     * - `expired`（2026-12-15，P0-6）：审批卡 TTL 过期导致挂起轮不再可续跑 ⇒ 结案标记；
     * - `abandoned`（2026-12-15，P0-4 / B14）：审批已通过但续跑从未发生的历史孤儿 ⇒ 未执行结案；
     * - `saved` / `hit` / `miss`：输入快照的生命周期审计（历史口径，保留兼容）。
     */
    phase:
      | 'suspended'
      | 'resumed'
      | 'expired'
      | 'abandoned'
      | 'saved'
      | 'hit'
      | 'miss';
    /** 挂起 / 续跑所属回合号（跨挂起回合的**唯一归属键**；`saved`/`hit`/`miss` 可省略） */
    turn?: number;
    /**
     * `phase='suspended'` 时的**回合级终态**（与 `turn/end.terminationReason` 同义）。
     *
     * 为什么需要：L5 起挂起轮不写 `turn/end` ⇒ 刷新/回放（服务端 `EventMessageDeriver`）
     * 若只认 `turn/end` 就会丢掉 `awaiting_approval`；本字段由写入侧（app，常量
     * `TRANSIENT_AWAITING_APPROVAL`）提供，读取侧通用消费，不在 packages 另立状态字面量。
     */
    terminationReason?: string;
    /** 挂起点：审批调用的 `assistant/tool_call` 事件 seq（0/缺失 = 未知） */
    suspendedAtCallSeq?: number;
    /** `phase='expired'` 时的结构化归因（值域与 `turn/end.terminationReason` 同源） */
    reason?: string;
    /** 本次挂起/续跑对应的审批卡 id（P0-4 / B16：续跑绑定键之一） */
    inboxId?: string;
    /** 本次挂起/续跑对应的工具调用 id（P0-4 / B16：续跑绑定键之一） */
    toolCallId?: string;
    /** 模型可见输入的条数（saved/hit）；miss 时省略 */
    messageCount?: number;
    /** 输入内容的稳定哈希（saved/hit；不落全文） */
    apiMessagesHash?: string;
    /** 仍待审批的调用数（saved/miss） */
    pendingCallCount?: number;
    /**
     * 未命中原因（枚举，禁按文案判定，CS02）：
     * `missing`=无快照 / `pending-mismatch`=待审批集合与本次重放不一致 /
     * `messages-differ`=快照归一后与现状重建不逐字节相等。
     */
    missReason?: 'missing' | 'pending-mismatch' | 'messages-differ';
  };

  /**
   * 编排模式**决策轨迹**（2026-10-07，`.trae/specs/pattern-catalog-reachability-and-persistence.md`；
   * log-only，**不入消息 surface**，与 `agent/recovery` / `session/wake` / `evolution/applied` 同口径）。
   *
   * 立项理由 = **可排查**：此前模式选择只有 `logger.info('pattern.selected')` /
   * `logger.debug('pattern.none')` ⇒ 会话结束后无法按序重建"这次为什么没走研究模式"
   * （选了哪个 / 装配是否 `ready` / 是否被功能门控挡下 / 最终有没有生效）。
   *
   * ⚠️ 如实边界：pattern 选择**不直接进入模型请求** ⇒ 本事件**非** `project_rules §1.6`
   * 「模型可见 ⇔ 已落盘」红线所迫；它记录的是**编排决策**，不宣称对红线有贡献。
   */
  'pattern/decision': {
    /**
     * 决策发生点（闭集；将来新增 pattern 消费点须**同批**扩此联合，否则轨迹不完整）
     *
     * - `research_dispatch`：PDCA 长任务升级闸门内的研究分流（`PdcaLaunchCoordinator.maybeLaunch`）；
     * - `turn_dispatch`（2026-11-15，`.trae/specs/self-verify-turn-surface.md`）：
     *   **每轮入口**的验证线路判定（`chat/manager/verifyRecipeTurn.ts`）—— 仅在命中
     *   verify / refine 意图时落一条（低频），供 `SELF_VERIFY_PATTERN` 默认关判据① 度量。
     */
    site: 'research_dispatch' | 'turn_dispatch';
    /** 选择层产出的模式名（`null` = 无匹配，**如实记录**，不臆造） */
    selected: string | null;
    /** 装配状态（仅 `selected` 非空时给出） */
    status?: 'ready' | 'unavailable';
    /** 可执行路由（仅 `status === 'ready'`） */
    route?: string;
    /** 命中模式声明的功能门控（仅该模式有门控时；`enabled` = 本次判定时刻的值） */
    featureGate?: { flag: string; enabled: boolean };
    /** 是否**因此实际进入**该模式分支（`false` = 命中但被门控 / 装配拦截） */
    applied: boolean;
  };

  // ─── 富块事件载荷（M4-1-a 扩展） ───
  /**
   * 富状态块（上下文压缩、重连提示、异常水位、错误提示等一次性提示块）
   * 不参与 meaningful 判断，仅作为 UI 装饰层。
   */
  'assistant/status': {
    /** 提示内容 */
    content: string;
    /** 状态子类型（compaction/watermark/reconnect/error 等，缺省为普通提示） */
    statusType?: 'compaction' | 'watermark' | 'reconnect' | 'error' | string;
    /** 阶段（compaction 使用：compacting/done/error） */
    phase?: 'compacting' | 'done' | 'error';
    /** 工具状态块关联的 toolCallId（C-1 schema 对齐前端 P1-6：按 toolCallId 去重） */
    toolCallId?: string;
    /** 结构化水位数据（statusType='watermark' 时存在，C-1 schema 对齐前端 P1-3） */
    watermark?: { pct: number; severity: 'warn' | 'compact' };
    /**
     * A1 T4（2026-10-05）：**挂起提问的结算标记**（`statusType='suspension_settled'` 时写入）。
     *
     * 含义：`questionId` 对应的挂起提问已被 fail-closed **明确结算**（超时 / 无恢复通道），
     * 不再是待答状态。挂起清单投影据此把该提问视为**已解析**（幂等：重启不会重复结算）。
     */
    questionId?: string;
  };

  /**
   * 用户提问卡片（ask_user_question 工具触发）
   * 与前端 QuestionData 结构一致。
   */
  'assistant/question': {
    questionId: string;
    question: string;
    header: string;
    options: Array<{
      label: string;
      description?: string;
      /**
       * CS02（2026-10-05）：选项的**结构化语义**（决策门控下发时写入）。
       * 回放 / 审计据此重建「取消」判定，无需对 `label` 做字面量匹配。
       * 非门控提问（普通 question 工具）无此字段。
       */
      outcome?: 'continue' | 'cancel';
    }>;
    multiSelect?: boolean;
  };

  /**
   * TODO 任务卡（todo_write 工具触发，统一全量 write 快照）
   * 生产者仅产 action='write'（携带完整 taskCard）。增量 update 事件已废弃：
   * 后端 streamMessageFlow 恒产 write，前端 derive 与回放 deriver 均按 write 整卡替换。
   */
  'assistant/todo': {
    action: 'write';
    /** 完整任务卡 */
    taskCard?: {
      title: string;
      status: 'planning' | 'executing' | 'done';
      tasks: Array<{
        id: string;
        name: string;
        status:
          | 'pending'
          | 'in_progress'
          | 'completed'
          | 'failed'
          | 'blocked'
          | 'skipped';
        dependsOn: string[];
        result?: string;
        durationMs?: number;
        /** D3（2026-12-07）：逐项执行证据（false ⇒ 待验证；缺省 = 旧数据） */
        verified?: boolean;
      }>;
      planId?: string;
    };
  };

  /**
   * 文档工作流进度
   * 与前端 DocWorkflowProgressData 结构保持一致。
   */
  'assistant/doc_workflow': {
    title: string;
    format: 'docx' | 'pptx' | 'html' | 'pdf';
    currentStage: 'outline' | 'filling' | 'compose';
    stages: Record<
      'outline' | 'filling' | 'compose',
      {
        status:
          | 'pending'
          | 'in_progress'
          | 'awaiting_confirm'
          | 'completed'
          | 'failed';
        progress?: number;
        description?: string;
        nodes?: Array<{
          id: string;
          title: string;
          status: 'pending' | 'in_progress' | 'completed' | 'failed';
          hasImage?: boolean;
        }>;
      }
    >;
    outputFilePath?: string;
    error?: string;
  };

  /**
   * P2-A（2026-09-17）：PDCA 自动启动快照（聊天正文内嵌卡片承载的启动态）
   * 只落启动快照；实时阶段进度走 /v1/events 的 pdca:* 通道不经此事件。
   */
  'assistant/pdca_workflow': {
    decision: 'pdl' | 'stage-chain' | 'research';
    stage?: 'plan' | 'execute' | 'review' | 'decide';
    status?: 'started' | 'running' | 'completed' | 'failed';
    message: string;
    projectId?: string;
    reasons?: string[];
  };

  // ─── 工作流 run 记录（P0-1 接入点第二刀 ②b，2026-09-24） ─────────────────
  //
  // 来源：workflow seam 的 `WorkflowRunObserver` 两级回调 → 工具 `metadata.workflowRun`
  // （`modules/workflow/runRecordCollector.ts` 装配）→ `MessageToEventMigrator` 投影。
  //
  // **刻意内联字段而非跨包导入 seam 类型**：与既有 `assistant/doc_workflow` 同口径 ——
  // 事件载荷是前后端共享的**自包含 schema**，导入实现域类型会让契约随实现漂移。
  // 一致性由编译期承担：改名/改形状必须同时改 seam 的类型（两边都有穷尽检查）。

  /** 工作流 run 开始（一次 run 一条，与 `assistant/workflow_run_end` 配对） */
  'assistant/workflow_run_start': {
    /** 运行标识（seam 生成，形如 `wf_<ts>_<seq>`） */
    runId: string;
    workflow: string;
    providerId: string;
    /** 计划执行的步骤 id（拓扑序） */
    steps: string[];
    startedAt: number;
  };

  /** 工作流 run 结束（该 run 的**最后一条**事件） */
  'assistant/workflow_run_end': {
    runId: string;
    workflow: string;
    providerId: string;
    /** 与 seam 的 `WorkflowStopReason` 同源（不另立第二套停止语义） */
    stopReason: 'completed' | 'cancelled' | 'error';
    /** 已成功完成的步骤 id */
    completedSteps: string[];
    /** 首个未完成的步骤 id（仅 stopReason='error' 时给出） */
    failedStep?: string;
    error?: string;
    durationMs: number;
    /**
     * 失败步骤的**上游根因候选**，按因果强度降序（P0-2）。
     * 仅在 error 且能定位 `failedStep` 时给出；`pathEvidenceRefs` 形如
     * `run:<runId>#step:<stepId>`，供独立复核。
     */
    rootCauseCandidates?: Array<{
      nodeId: string;
      score: number;
      distance: number;
      pathEvidenceRefs: string[];
    }>;
  };

  /** 工作流步骤开始（成员级；配对不变式由 seam 账本保证） */
  'assistant/workflow_step_start': {
    runId: string;
    stepId: string;
    /** 实际调用的工具名 */
    tool: string;
    description: string;
    startedAt: number;
  };

  /** 工作流步骤结束 */
  'assistant/workflow_step_end': {
    runId: string;
    stepId: string;
    tool: string;
    description: string;
    outcome: 'completed' | 'failed' | 'cancelled' | 'skipped';
    /** 耗时（ms，由 seam 账本按 start/end 计算） */
    durationMs: number;
    /** 由 seam **强制结算**（Provider 未上报结束，如取消宽限期到期） */
    synthesized?: boolean;
    error?: string;
    /** 实际尝试次数（重试后 > 1） */
    attempts?: number;
    /** 循环步骤每轮记录（#1620：iteration/ok/attempts/durationMs/tokens/error + 评估字段） */
    iterations?: Array<{
      iteration: number;
      ok: boolean;
      attempts: number;
      durationMs: number;
      tokens?: number;
      error?: string;
      criteria?: string[];
      verdict?: string;
      decision?: 'approve' | 'reject' | 'escalate' | 'unknown';
      passed?: boolean;
      confidence?: number;
      checks?: Array<{ item: string; passed: boolean }>;
      feedback?: string;
      stopReason?:
        | 'passed'
        | 'max_iterations'
        | 'budget_exhausted'
        | 'error'
        | 'cancelled';
    }>;
    /** 循环终止原因（#1620） */
    stopReason?:
      | 'passed'
      | 'max_iterations'
      | 'budget_exhausted'
      | 'error'
      | 'cancelled';
  };

  /**
   * 输出截断提示（finishReason='length' 时追加，与 assistant/text 同级渲染为 text block）
   */
  'assistant/truncation': {
    /** 截断原因（当前仅 length） */
    reason: 'length';
    /** 提示文本（追加到正文中） */
    suffix: string;
  };

  /**
   * 交付物卡片（E-1，2026-08-23；对齐前端 DeliverableData）
   * AI 完成工作后推送的文件变更列表。
   */
  'assistant/deliverable': {
    files: Array<{
      path: string;
      change: 'added' | 'modified' | 'deleted';
      status: 'pending' | 'verified' | 'failed';
      /** 阶段 3：超过变更摘要上限（仅登记元数据，不读取正文/不算 diff） */
      oversized?: boolean;
      beforeBytes?: number;
      afterBytes?: number;
      note?: string;
    }>;
    summary: string;
    checks?: Array<{ name: string; passed: boolean; detail?: string }>;
    actions?: Array<{
      label: string;
      action: 'accept' | 'reject' | 'retry';
      file?: string;
    }>;
  };

  /**
   * diff 卡片（E-1，2026-08-23；对齐前端 DiffData）
   * AI 代码变更的 unified diff 格式预览。
   */
  'assistant/diff': {
    file: string;
    diff: string;
    language?: string;
    stats?: { additions: number; deletions: number };
  };

  /**
   * Code Mode 执行事件（CM-5，2026-08-25）
   * 记录 code_run 工具执行：每轮代码版本 + 结果 + 内部工具调用摘要（不逐条落 tool_call）。
   * round 序号同时供轮次计数事件流重建（CM-1 持久化）。
   */
  'assistant/code_run': {
    /** 本轮编排代码（完整版本） */
    code: string;
    /** 轮次序号（供轮次计数事件流重建） */
    round: number;
    /** 执行结果分类 */
    status:
      | 'completed'
      | 'failed'
      | 'compiled-error'
      | 'security-rejected'
      | 'timeout'
      | 'canceled';
    /** 结构化结果（done(result) 携带） */
    output?: unknown;
    /** 错误信息 */
    error?: string;
    /** 结构化错误（顶层异常帧） */
    structuredError?: { type: string; message: string; stack?: string };
    /** 内部工具调用摘要（CM-5：不逐条落独立 tool_call 事件） */
    toolCalls?: Array<{
      name: string;
      argsHash: string;
      truncatedResult?: string;
      ok: boolean;
    }>;
    /** 用户脚本日志（截断） */
    logs?: string[];
    /** 执行耗时（ms） */
    durationMs?: number;
  };

  // ─── Execution 生命周期（PR5-S3，2026-10-09；log-only，不入消息 surface） ───
  /**
   * Execution **状态迁移**审计。
   *
   * 立项理由 = **可重建**：Execution 生命周期（PR1 起）此前仅在内存 + `execution_events` 表；
   * 会话事件流内没有它的轨迹 ⇒ 会话结束后无法按序重建"这次运行的 execution 状态如何演进"。
   * ⚠️ 如实边界：execution 状态**不直接进入模型请求** ⇒ **非** `project_rules §1.6` 红线所迫。
   */
  'execution/status_changed': {
    /** Execution 标识 */
    executionId: string;
    /** 代次（generation fencing） */
    generation: number;
    /** 迁移前状态（新建时为 `null`） */
    from: string | null;
    /**
     * 迁移后状态（闭集见 `execution/types.ts` 的 `EXECUTION_STATUSES`：
     * QUEUED / RUNNING / WAITING_USER / CANCEL_REQUESTED / CANCELLED / COMPLETED / FAILED / STALE）
     */
    to: string;
    /** 归属消息 id（若有） */
    messageId?: string;
  };

  /**
   * Execution **恢复**审计（启动期 `recover()`）。
   *
   * 处置动作：心跳陈旧 ⇒ `stale`（孤儿：置 `STALE` + `generation++`）；否则 `kept`。
   */
  'execution/recovery': {
    executionId: string;
    /** 处置动作 */
    action: 'stale' | 'kept';
    /** 恢复前状态 */
    priorStatus: string;
    /** 恢复前代次 */
    priorGeneration: number;
    /** 处置后代次（`action='stale'` 时为 `priorGeneration+1`） */
    generation?: number;
    /**
     * R3（2026-10-09，第九轮 §2.2 崩溃窗口）：本次恢复把**未结算工具调用**标为 `unknown` 的条数
     * —— 崩溃后外部副作用是否完成**不可知**，恢复侧据此**不盲目重放不可逆操作**。
     */
    unsettledToolCalls?: number;
  };

  /**
   * Execution **PREPARED 快照**（T1-13 / `✅-4`，2026-10-13）。
   *
   * 立项理由 = **可复现**：动态可见性清单的**最终快照**须在 PREPARED 阶段**随会话事件落盘**，
   * 重放（`recover`）必须**读该落盘快照**、**严禁直读当前运行时 Profile** —— 否则长任务运行期
   * 用户改动 Profile 会导致重放工具面与历史不一致（破坏可复现性红线）。
   *
   * ⚠️ 与四原语**遥测广播**（`state/engine/projectionBroker.ts`，受 `STATE_PROJECTION_BROADCAST`
   * 门控）**语义不同**：本事件是**落盘事实**（写前持久化），**不**受该开关门控。
   * ⚠️ 与 `context/model-input`（`RequestSnapshotService`）**口径不同**：后者记 **trim 前 + 全量注册表**，
   * 本事件记 **trim 后最终可见集**（只存**工具名**，不存 schema 正文）。二者**不合并**（CS01 已核）。
   */
  'execution/prepared': {
    /** Execution 标识 */
    executionId: string;
    /** 代次（generation fencing） */
    generation: number;
    /** 归属消息 id（若有；入口未下传则省略） */
    messageId?: string;
    /**
     * PREPARED 时点**最终可见工具名**（去重 + **稳定排序**）。
     * 只存**名字**：schema 正文由 `context/model-input` 承担（避免双份体积）。
     */
    visibleTools: string[];
    /** 裁剪判据留痕（与 `selectToolsForTurn` 的 `taskType` 同源；未判定 ⇒ 省略） */
    taskType?: string;
  };

  /**
   * P36-b（2026-11-02）：**消息归属判定**（log-only，不进消息 surface）。
   *
   * 记"这条消息进入时，会话被谁持有、判定为什么动作"——用于审计与面板复算，
   * 不驱动状态机（归属是**派生视图**，不写状态位）。
   */
  'execution/ownership_decision': {
    /** 本次执行标识（判定发生在 acquire 之后 ⇒ 必有） */
    executionId: string;
    /** 判定动作（当前策略只有 accept / queue；严格模式留作后续开关） */
    action: 'accept' | 'queue';
    /** 判定理由（闭集，禁止自由文本） */
    reason:
      | 'session_free'
      | 'owner_autonomous'
      | 'owner_manual'
      | 'occupied_unknown';
    /** 会话当前的持有者类别 */
    ownerKind: 'none' | 'autonomous' | 'manual';
    /** 持有者的工作项（自主持有时有值） */
    ownerTicketId?: string;
    /** 归属消息 id（入口未下传则省略） */
    messageId?: string;
  };

  // ─── 审批四段（P5-1，2026-10-28；规格 `.trae/specs/p5-runtime-hardening-specs.md` §1） ───
  // 四段是**同一条审批链的四个可观测点**。顺序判据在判定内核
  // `app/src/permission/approvalStages.ts`（本映射只描述"每一段留什么"）。
  // log-only：不进消息 surface（与 `agent/recovery` / `session/wake` 同口径）。
  //
  // `decision` 词表与本仓 Inbox 四档一一对应（实测 `PermissionChecker._submitToInbox`
  // 的 `options`）：`approve`→`allow_once`、`approve_session`→`allow_session`、
  // `approve_task`→`allow_task`（P2 任务档）、`allowlist_*`→`allow_always`、其余→`deny`。
  // 规格 §1.1 原写三值，`allow_always` 与 `allow_task` 是**取证后的补充**
  // （持久化白名单与任务档都是既有一等能力，不能记账成 session）。

  /** ① 申请：工具请求审批（尚未呈现给用户） */
  'approval/requested': {
    /** 审批链 id（同一条链的四个事件共用；不复用 Inbox 项 id —— 复用卡时卡 id 会重复） */
    approvalId: string;
    toolName: string;
    /** 风险级（与审批卡同一口径，`RiskClass` 取值） */
    risk: string;
    /** 参数摘要（脱敏 + 截断；不落明文全量参数） */
    inputPreview?: string;
    /** 关联执行身份（有则记，便于把审批挂回 execution 轨迹） */
    executionId?: string;
  };

  /** ② 呈现：审批卡已落成，用户侧可见（含可选项与授权维度摘要） */
  'approval/presented': {
    approvalId: string;
    toolName: string;
    risk: string;
    /** 可选项（Inbox 卡原文词表：`approve` / `approve_session` / `allowlist_*` / `deny`） */
    options: string[];
    /** 授权维度摘要（`approvalFingerprint` 的 hash；只落摘要，不落明文参数） */
    fingerprintHash?: string;
    /** 承载呈现的 Inbox 项 id（复用既有卡时即该卡 id） */
    inboxItemId?: string;
  };

  /** ③ 决定：用户作答或超时（超时按既有 `timeoutToDeny` 口径记 `deny`） */
  'approval/decided': {
    approvalId: string;
    decision:
      | 'allow_once'
      | 'allow_session'
      | 'allow_task'
      | 'allow_always'
      | 'deny';
    /** 决定来源；`timeout` = fail-closed 自动拒绝，`timeout_ai` = 低风险超时自动放行 */
    by: 'user' | 'timeout' | 'timeout_ai';
    /** 原始回复值（对账用；`by:'timeout'` 时省略） */
    reply?: string;
  };

  /** ④ 留痕：放行缓存/规则落盘结果（与 `ApprovedCommandRegistry` 同口径） */
  'approval/recorded': {
    approvalId: string;
    decision:
      | 'allow_once'
      | 'allow_session'
      | 'allow_task'
      | 'allow_always'
      | 'deny';
    /** 放行缓存键（`hashCommandForExecution(approvalFingerprint)`） */
    commandHash?: string;
    /**
     * 留痕范围：`once` / `session` / `task` / `always`。
     *
     * ⚠️ P2-4（2026-11-07）：`once` 的含义是**同一命令指纹在短 TTL（默认 5 分钟）内可复用**，
     * **不是**"批准一次即失效"（执行后不消费缓存放行记录）。字面量为既成事件契约，语义真源见
     * `packages/infra/src/permission/ApprovedCommandRegistry.ts` 的 `APPROVAL_SCOPE_COMMAND_TTL`。
     * `deny` ⇒ `once`（拒绝不落任何放行）。
     */
    scopeKind: 'once' | 'session' | 'task' | 'always';
  };

  // ─── 权限自动放行审计（P0 默认安全清单 L52，2026-12-20；log-only） ───
  /**
   * `auto-local` 自动放行审计（会话回放可见；不入消息 surface）。
   *
   * 与 `security-audit.log` 的 `approval:auto` 同源（入口 `auditAutoAllow` 双写）；
   * 只记工具/风险/规则/依据，不落明文参数。
   */
  'permission/auto_allowed': {
    toolName: string;
    risk: string;
    /** 命中规则（当前会话事件只写 `approval:auto`；保留枚举与审计口径一致） */
    rule: 'approval:auto' | 'approval:sandbox' | 'approval:eval-domain';
    /** 放行依据（如 `session auto-local: workspace-bounded write`） */
    detail?: string;
  };

  // ─── 状态机转移审计（P2-1 / R09-013，2026-11-24） ───
  /**
   * 持久化状态机的**通用转移审计**（log-only，不进消息 surface）。
   *
   * 立项理由 = **可重建**：除 execution / goal / 工作流已有专用事件外，其余持久化机器
   * （sessionState / toolCall / selfWake / inboxApproval / plan / effectQueue …）的转移
   * 此前只有 logger 文本或业务表，会话结束后无法按序重建"这次运行里状态怎么演进"。
   *
   * 机器 id 取 `packages/infra/src/state/engine/stateMachineCatalog.ts` 的 `id`（闭集由目录保证）；
   * `from` / `to` 取该条目 `states` 的取值（不在此重复声明词表）。
   * ⚠️ 如实边界：状态**不直接进入模型请求** ⇒ **非** `project_rules §1.6` 红线所迫。
   */
  'state/transition': {
    /** 目录机器 id（如 `sessionState` / `inboxApproval` / `plan`） */
    machine: string;
    /** 转移前状态（首次创建时为 `null`） */
    from: string | null;
    /** 转移后状态 */
    to: string;
    /** 触发原因（有则记；自由文本，仅用于排查） */
    reason?: string;
    /** 实体标识（taskId / planId / wakeId / inboxItemId / toolCallId 等） */
    subjectId?: string;
  };
}

/** context/compaction 事件的失败阶段取值（单一事实源；避免调用方写裸字面量触发状态字面量棘轮） */
export const COMPACTION_EVENT_PHASE_FAILED = 'failed' as const;
