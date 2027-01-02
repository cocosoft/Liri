/**
 * 流式聊天载荷契约（SSE `ChatStreamChunk` 及其依赖块），2026-12-01（packages 独立化 P2）
 *
 * 迁移自 `app/src/runtime/api/CoreAPI.ts`：`packages/channels` 的流式消费
 * （`routing/streamConsumption.ts` / `runtimePorts.ts`）需要同一份契约，而 packages 不得依赖 app。
 * 依赖的 `ToolCallStatus` / `TodoBlockData` / `DocWorkflowProgressData` 一并下沉 `shared/`，
 * 使本文件**零 app/service 依赖**。`CoreAPI.ts` 按原路径**再导出**，既有消费者零改动。
 */

import type { DocWorkflowProgressData } from './doc-workflow';
import type { TodoBlockData } from './todo-block';
import type { ToolCallStatus } from './tool-call-status';

/** Token 用量信息 */
export interface StreamUsageInfo {
  inputTokens: number;
  outputTokens: number;
  totalTokens: number;
  estimatedCostUsd?: number;
  cacheReadTokens?: number;
  cacheCreationTokens?: number;
}

/** 工具需要用户交互时的选项数据 */
export interface QuestionOption {
  label: string;
  description: string;
}

/** 工具需要用户交互时的提问数据 */
export interface QuestionData {
  questionId: string;
  question: string;
  header: string;
  options: QuestionOption[];
  multiSelect?: boolean;
  /** 提问类型（v0.5 新增，对齐 PendingQuestion.type） */
  questionType?: 'choice' | 'open' | 'confirm';
}

/** 流式终止块类型常量（单一事实源，供后端可见活动判定引用） */
export const STREAM_CHUNK_DONE = 'done' as const;

export interface ChatStreamChunk {
  type:
    | 'text'
    | 'thinking'
    | 'tool_call'
    | 'status'
    | typeof STREAM_CHUNK_DONE
    | 'error'
    | 'question'
    | 'todo'
    | 'execution_phase'
    | 'context_state'
    | 'doc_workflow'
    | 'deliverable'
    | 'diff';
  content: string;
  sessionId: string;
  toolCall?: ToolCallSpec;
  status?: string;
  /** P1-7（2026-08-23）：text/thinking chunk 携带归属 assistant 消息 id（SSE 透传） */
  messageId?: string;
  /**
   * O2-4（2026-09-24「会话暴露问题分析与优化方案」§五）：**正文取代标记**（仅 `type='text'`）。
   *
   * `true` = 本 delta **取代**该消息此前已下发的正文（续接/重试轮的首个 delta）。
   * 后端每轮把 `assistantMessage.content` 整体替换为本轮文本；前端此前只 append ⇒ 前端多出
   * 重复段落且与落盘不同源（违反 `project_rules §1.6`「所见即所存」）。前端收到本标记须**清空
   * 该消息已累积的正文块**再追加，使流内视图与落盘一致。
   */
  replace?: boolean;
  /** 仅当 type='status' 且为工具状态块时存在：关联的 toolCallId（前端按 toolCallId 去重，CS02） */
  toolCallId?: string;
  usage?: StreamUsageInfo;
  /** 仅在 type='question' 时存在 */
  questionData?: QuestionData;
  /** 仅在 type='todo' 时存在 */
  todoData?: TodoBlockData;
  /** 仅在 type='execution_phase' 时存在：执行阶段数据 */
  executionPhase?: ExecutionPhaseData;
  /** 交付物数据（DeliverableData 格式） */
  deliverableData?: DeliverableBlockData;
  /** diff 数据 */
  diffData?: DiffBlockData;
  /** 仅在 type='doc_workflow' 时存在：文档工作流进度数据 */
  docWorkflowData?: DocWorkflowProgressData;
  /** 工作模式（Plan/Do） */
  mode?: 'plan' | 'do';
  /** 仅当 type='done' 时存在：模型的终止原因 */
  finishReason?: string;
  /**
   * 仅当 type='done' 时存在：**主循环终止判定**（`turn/end.terminationReason` 同源）。
   *
   * 与 `finishReason`（provider 末次响应）分开：长程轮正常收尾常报 `tool_use`，
   * 「这轮为什么停下」只看本字段。前端据此在消息内显示徽标，无需等刷新后的事件回放。
   */
  terminationReason?: string;
  /** 仅当 type='context_state' 时存在：上下文水位 */
  watermarkState?: {
    currentTokens: number;
    contextLimit: number;
    ratio: number;
    severity: 'normal' | 'warn' | 'compact';
  };
  /** 状态子类型 — 替代前端对 content 的字符串匹配 (CS02) */
  statusType?:
    | 'ai_thinking'
    | 'retry'
    | 'task_all_done'
    | 'resume'
    | 'tool_retry'
    | 'compaction'
    | 'tool_running'
    | 'tool_completed'
    | 'tool_failed'
    // 2026-12-02：工具执行中间进度（`工具执行中 N%`，用户可见但完成后清理）
    | 'tool_progress'
    // A3（2026-09-05）：截断状态标记（取代 content 文本匹配）
    | 'truncated'
    // 2026-12-11：**强制收敛**（探索疲劳 / 探索预算 / 重读收敛）——主动收尾并已总结，
    // 既不是"完成"也不是"被截断"。此前借 `truncated`，按状态标记消费的端会读错语义。
    | 'converged'
    // A1 T4/T5（2026-10-05）：挂起提问 fail-closed 结算（用户可见，不静默）
    | 'suspension_settled';
  /** 压缩状态阶段（仅 statusType='compaction' 时存在）：compacting=进行中 / done=完成 / error=压缩或构建异常（P0-1） */
  phase?: 'compacting' | 'done' | 'error';
  /**
   * 结构化错误码 — 替代前端对 error message 的字符串匹配 (CS02)
   *
   * G-2（2026-10-11，Spec `daily-budget-over-limit-ux.md` §5-A / §5-D-1）：**已知码 + 开放取值**。
   *
   * 此前是**闭集**，但业务码本身源自 `AppError.code`（**开放字符串**，如 `DAILY_BUDGET_EXCEEDED`）
   * ⇒ 真实业务码只能靠 `as ChatStreamChunk` **强转**才带得出来（T3 的"码保真"因此不得不强转，
   * 类型在说谎）。`(string & {})` 的作用：已知码保留 IDE 自动补全与检索面，同时**如实**允许
   * 任意业务码透传（消费方一律按 `chunk.errorCode || 'UNKNOWN'` 兜底，见 `chat-handlers`）。
   */
  errorCode?:
    | 'UNKNOWN'
    | 'RATE_LIMITED'
    | 'AUTH_ERROR'
    | 'QUOTA_EXCEEDED'
    | 'CONNECTION_RESET'
    | 'STREAM_INTERRUPTED'
    | 'BACKEND_UNREACHABLE'
    // 已知业务码（保留补全；开放取值见末行）
    | 'DAILY_BUDGET_EXCEEDED'
    | (string & {});
  /** 前端导航/提示元数据（如 create_project 完成后建议跳转到项目页） */
  _meta?: Record<string, unknown>;
}

/** 执行阶段数据 */
export interface ExecutionPhaseData {
  phase:
    | 'analyzing'
    | 'designing'
    | 'implementing'
    | 'verifying'
    | 'presenting';
  progress: number;
  description: string;
  steps?: {
    name: string;
    status: 'pending' | 'in_progress' | 'done' | 'failed';
  }[];
  /** 完整 steps 条目数（截断前），供前端显示真实计数 */
  totalSteps?: number;
  /** 是否因超长被截断（仅保留最近 N 条，见 ToolLoopRunner.MAX_HEARTBEAT_STEPS） */
  truncated?: boolean;
  currentStep?: string;
}

/** 交付物块数据 */
export interface DeliverableBlockData {
  files: {
    path: string;
    change: 'added' | 'modified' | 'deleted';
    status: 'pending' | 'verified' | 'failed';
    /** 阶段 3：超过变更摘要上限（仅登记元数据，不读取正文/不算 diff） */
    oversized?: boolean;
    beforeBytes?: number;
    afterBytes?: number;
    note?: string;
  }[];
  summary: string;
}

/** diff 块数据 */
export interface DiffBlockData {
  file: string;
  diff: string;
  language?: string;
}

/**
 * 工具调用描述
 *
 * `status` **引用** `ToolCallStatus`（唯一事实源：`shared/types/tool-call-status.ts`，
 * 历史定义在 `execution/types.ts`，2026-12-01 下沉）——
 * 含 `unknown`（恢复期"副作用不可知"结算态，P0-4）：流式路径**无该值生产者**（生产者 = 恢复期回填），
 * 故此处放宽**不改变任何运行时行为**，仅让"结果不可知"这一真实语义在门面上**有类型可表达**。
 */
export interface ToolCallSpec {
  id: string;
  name: string;
  arguments: Record<string, unknown>;
  status?: ToolCallStatus;
  /** P0-2（2026-08-14）：工具执行结果（普通工具经 tool_end 下发，前端渲染结果内容） */
  result?: unknown;
  /** 工具执行失败原因（仅 status='failed' 时存在，前端日志面板据此展示失败原因） */
  error?: string;
  /**
   * 2026-12-02：结构化失败归因（`not_found` / `permission_denied` / `env_unavailable` /
   * `sandbox_denied` / `tool_error` / `aborted` …）。
   *
   * 与 `isError` 分开：`not_found` 等**不是执行失败**（INV-EC-O2），但必须在界面上
   * 与"成功"区分（此前前端完全未消费该字段 ⇒ 文件不存在也显示 ✅）。
   */
  failureKind?: string;
}
