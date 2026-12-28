// MIT License
// Copyright (c) 2026 190615273@qq.com
//
// Permission is hereby granted, free of charge, to any person obtaining a copy
// of this software and associated documentation files (the "Software"), to deal
// in the Software without restriction, including without limitation the rights
// to use, copy, modify, merge, publish, distribute, sublicense, and/or sell
// copies of the Software, and to permit persons to whom the Software is
// furnished to do so, subject to the following conditions:
//
// The above copyright notice and this permission notice shall be included in all
// copies or substantial portions of the Software.
//
// THE SOFTWARE IS PROVIDED "AS IS", WITHOUT WARRANTY OF ANY KIND, EXPRESS OR
// IMPLIED, INCLUDING BUT NOT LIMITED TO THE WARRANTIES OF MERCHANTABILITY,
// FITNESS FOR A PARTICULAR PURPOSE AND NONINFRINGEMENT. IN NO EVENT SHALL THE
// AUTHORS OR COPYRIGHT HOLDERS BE LIABLE FOR ANY CLAIM, DAMAGES OR OTHER
// LIABILITY, WHETHER IN AN ACTION OF CONTRACT, TORT OR OTHERWISE, ARISING FROM,
// OUT OF OR IN CONNECTION WITH THE SOFTWARE OR THE USE OR OTHER DEALINGS IN THE
// SOFTWARE.

/**
 * ToolLoopRunner — 工具循环执行器（M6：实现已删除，仅保留类型契约）
 *
 * P1-2（08-09）：从 ChatManager.streamMessage 提取工具循环核心逻辑。
 * P1-3 M4（2026-08-13）：while 循环实现收敛到 ReActLoop 骨架（ReActToolLoop 子类），
 * 本文件仅保留 ToolLoopContext / ToolLoopInput 类型定义供调用点与子类使用。
 * 旧实现历史见 git（commit 1dc6f33e 之前版本）。
 */

import type {
  ParsedToolCall,
  ToolDefinition,
  ChatResponse,
  ChatMessage,
  ThinkingProviderChunk,
} from '@modules/ai';
import type { ToolCall, ToolResult } from '@modules/session/types/tool.js';
import type { Message } from '@modules/session/types/message.js';
import type { ChatSession } from '@modules/session/types/session.js';
import type { ToolCallEventDetail } from '@modules/session/types/message.js';
import type { UnifiedTokenTracker } from '@modules/tokenBudget';
import type { PendingInteractionEntry } from '@openliri/infra/utils/pendingInteractions';
// S0（2026-12-11）：循环体只 emit 投影事件（写盘入口收敛到 `manager/messageProjection`）
import type { MessageProjectionEvent } from './manager/messageProjection';

/* ===================================================================
 *  ToolLoopContext — 工具循环所需的全部外部依赖
 * =================================================================== */

export interface ToolLoopContext {
  session: ChatSession;
  options: Record<string, unknown>;
  abortSignal: AbortSignal;

  /**
   * T2.3（2026-08-23）：tool_call 事件 seq 映射（toolCallId → 事件 seq）。
   * streamMessageFlow 在写 assistant/tool_call 事件时填充；ReActToolLoop 构造
   * toolResultMsg 时读取写入 metadata.callSeq，convertMessage 据此直读生成
   * tool/result.callSeq（闭环 A1③，前端配对不再依赖 -1 兜底）。
   */
  toolCallSeqMap?: Map<string, number>;
  /**
   * 续跑轮**重放**的调用 id（原回合已写过 `assistant/tool_call` 事件）。
   *
   * 用途：工具结果后处理在"审批前置"补写缺失的 tool_call 事件时跳过它们，
   * 避免同一 callId 挂两条助手消息（N-6 重复工具卡）。
   */
  replayedCallIds?: ReadonlySet<string>;

  // 工具执行
  executeTool: (
    toolCall: ToolCall,
    // 2026-08-24 进度链路打通：opts 增加 onProgress（工具细粒度进度回调）
    opts?: {
      useErrorHandler?: boolean;
      onProgress?: (progress: {
        toolUseID: string;
        data: Record<string, unknown>;
      }) => void;
    }
  ) => Promise<ToolResult>;

  /** P0-4（2026-08-14）：工具执行事件回调（对齐 TAOR 路径 ChatManagerTAORAdapter）。
   *  流式主链路在 act() 执行工具前后同步触发，使带参数的 tool_call chunk 正常产出
   *  （CoreAPIImpl.onToolCall start 分支携带完整参数）+ 工具完成状态提示。 */
  onToolCall?: (
    phase: 'start' | 'end',
    toolName: string,
    toolCallId: string,
    detail?: ToolCallEventDetail
  ) => void;

  // 交互（S4：条目形状与 TTL 判据收敛到 `@modules/utils/pendingInteractions`）
  pendingInteractions: Map<string, PendingInteractionEntry>;

  // 循环检测
  loopDetector: {
    detect(
      name: string,
      args: Record<string, unknown>
    ): { stuck: boolean; level?: string; detector?: string; message?: string };
    recordToolCallOutcome(
      name: string,
      args: Record<string, unknown>,
      result: unknown,
      error?: string
    ): void;
    recordTurn(hasToolCalls: boolean): void;
    /** P0-3（批次3）：每 run 复位（与 TAOR 的 run 前 reset 对齐） */
    reset(): void;
  };

  // 消息服务
  messageService: {
    createToolResultMessage(
      result: ToolResult,
      opts: { sessionId: string; metadata?: Record<string, unknown> }
    ): Message;
    createAssistantMessage(
      content: string,
      opts: { sessionId: string; id?: string }
    ): Message;
  };
  /**
   * S0（2026-12-11）：**循环体写盘的唯一通道** —— 只投递投影事件，不直调持久化。
   *
   * 写盘时机、同 id 幂等、事件溯源、限额改写等全部由订阅者
   * （`ChatMessagePersistence`）决定；循环不再知道"这条消息该怎么落盘"。
   */
  emitMessageProjection: (event: MessageProjectionEvent) => Promise<void>;
  /**
   * 等待 fire-and-forget 落盘完成（与宿主 `ChatManager.flushPendingPersists` 同源）。
   *
   * 2026-11-20（残留 1「写入顺序倒置」）：`addAndPersistMessage` 本身不阻塞调用方，
   * 若工具结果紧接着落盘，行顺序会变成 `tool…, assistant`。工具轮在落 `tool` 结果前
   * 需借此**显式等待**归属 assistant 先落盘。
   */
  flushPendingPersists?: () => Promise<void>;
  /** 语义耐久屏障（模型请求/工具执行前）；失败必须中止副作用 */
  ensureDurabilityBarrier?: (
    sessionId: string,
    boundary:
      | 'before_model_request'
      | 'before_tool_execution'
      | 'before_next_step'
  ) => Promise<void>;
  /** 读取会话事件（用于 step 边界消费持久化输入队列） */
  readSessionEvents?: (
    sessionId: string
  ) => Promise<import('@modules/session/types/events').LiriEvent[]>;

  // 检查点
  checkpointService: {
    saveCheckpointWithData(
      sessionId: string,
      messages: unknown[],
      metadata: unknown,
      state: unknown,
      label: string,
      description: string,
      isAuto: boolean,
      tokenCount: number
    ): Promise<unknown>;
  };
  streamingCheckpoint: {
    onToolCompleted(data: Record<string, unknown>): Promise<unknown>;
    /**
     * Task 5（预算挂起续跑）：日预算耗尽时落挂起检查点。
     *
     * **必填** —— 编译期强制**每个** `ToolLoopContext` 装配点显式接线；可选会让漏接线的入口
     * （如恢复路径 `ChatManager.resumeStream`）静默 no-op 并登记"已挂起但无检查点"的幽灵态。
     */
    suspend(reason: string): Promise<unknown>;
  };

  // LLM 客户端
  activeClient: {
    streamMessage(
      messages: ChatMessage[],
      options: Record<string, unknown>
    ): AsyncGenerator<string | ThinkingProviderChunk, ChatResponse>;
    sendMessage(
      messages: ChatMessage[],
      options?: Record<string, unknown>
    ): Promise<ChatResponse>;
    getProviderId(): string;
  };

  // 词元追踪（设计一 2026-08-26：方法带 sessionId 参数，多会话并发水位隔离）
  // C7 收敛：完整 UnifiedTokenTracker 类型——工具轮内压缩评估需 checkBeforeRequest
  unifiedTracker: UnifiedTokenTracker;
  /**
   * 用量记账。P2-2（2026-09-23）：`requestId` 为**可选透传**（= 同请求 `request/start`
   * 的 seq）。P1-16（2026-10-05）：工具轮现由 `StreamingLlm` 每次请求前产
   * `request/start` 并透传 requestId；缺失能力（无 `appendStreamEvent`）⇒ 不传。
   * 债四「换算接线」（2026-10-13）：`model`（本轮实际模型）供**金额**台账取价；缺失 ⇒ 不记金额。
   */
  recordChatResponseUsage: (
    sessionId: string,
    usage: unknown,
    requestId?: number,
    model?: string
  ) => void;
  /** AB-10 修复：工具轮次 LLM 用量上报（区别于 recordChatResponseUsage 的内部记账，此回调转发给 streamMessage 的 onUsage → 前端 usage 事件） */
  onToolUsage?: (usage: Record<string, unknown>) => void;

  // 工具结果注册表
  toolResultRegistry: {
    storeResult(
      sessionId: string,
      toolCallId: string,
      toolName: string,
      args: Record<string, unknown>,
      result: { result?: unknown; error?: string },
      round: number
    ): void;
    getCurrentRound(sessionId: string): number;
    nextRound(sessionId: string): number;
  };

  // 工具注册表（用于交互检查）
  toolRegistry: {
    getTool(name: string):
      | {
          requiresUserInteraction?: () => boolean;
          isDestructive?: (input?: Record<string, unknown>) => boolean;
          // M3-T3.2：读类并发判定（isConcurrencySafe 工具可并行执行）
          isConcurrencySafe?: (input?: Record<string, unknown>) => boolean;
        }
      | undefined;
  };

  // 工具定义
  toolDefinitions: ToolDefinition[];

  // 消息构建
  buildToolRoundMessages: (
    currentMessages: Record<string, unknown>[],
    currentAssistantMsg: Message,
    currentToolCalls: ParsedToolCall[],
    processedResults: Array<{
      normalizedToolCall: ToolCall;
      result: ToolResult;
    }>
  ) => Record<string, unknown>[];

  // 配置
  maxToolTurns: number;

  // 用量估算
  estimateMessagesTokens: (messages: unknown[]) => number;

  // M1 事件溯源（2026-08-23）：工具轮 text/thinking chunk 写 events.jsonl
  //（对齐 streamMessageFlow 主循环，缺失导致工具轮正文/思考不进事件流，重新打开正文缺失）
  // P1-16（2026-10-05）：返回类型据实修正 —— 运行期 `ChatManager.appendStreamEvent`
  // 返回 `{ok,reason?,tailSeq}`（`ChatManager.ts:2030`），此前声明为 `Promise<void>`
  // 与事实不符，被 `as unknown as ToolLoopContext` 掩盖。工具轮请求边界（request/start）
  // 需要读取 `tailSeq` 作 requestId，故按真实返回结构声明。
  appendStreamEvent?: (
    sessionId: string,
    event: {
      type: string;
      schemaVersion?: 1;
      seq: number;
      time: number;
      sessionId: string;
      data: unknown;
    }
  ) => Promise<{ ok: boolean; reason?: string; tailSeq: number }>;
  /**
   * P0-2（#1817）：模型请求压缩的提交/落盘端口（与 `ChatOrchestratorHost` 同源）。
   * 缺失（单测替身 / 无持久化能力的嵌入场景）⇒ 不执行模型压缩（避免只改请求侧造成事件/投影不一致）。
   */
  replaceSessionMessages?: (
    sessionId: string,
    messages: readonly unknown[]
  ) => Promise<void>;
  persistSessionMetadata?: (session: ChatSession) => Promise<void>;
  memoryManager?: {
    rollupSummary(
      sessionId: string,
      summary: string,
      keywords?: string[]
    ): void;
  } | null;
  rollupSessionSummaryToLongTerm?: (input: {
    sessionId: string;
    content: string;
    keywords?: string[];
    compactedRange?: { startSeq: number; endSeq: number };
    sourceEventSeqs?: number[];
    summarySeq?: number;
  }) => Promise<unknown>;

  /**
   * A 缺口修复（2026-09-02，P3-7f 基准实测）：工具轮正文聚合缓冲。
   * 与 streamMessageFlow 主回复流共用同一 text-batch 缓冲（EventLogStorage）——
   * 工具轮 text chunk 不再逐 chunk 写 assistant/text（此前 M1 逐条落盘造成
   * events.jsonl 写放大，P3-7f 同源长任务事件数 10K+，§12 A 列 ≤1.5K 未达标），
   * 而是缓冲后随下次 append（thinking flush / tool_call / tool/result 等）自动
   * flush 为 assistant/text-batch（F-2 语义等价；seq 顺序由 append 前自动 flush
   * 保证：缓冲正文先落盘，后续事件 seq 在其后）。
   * 缺失时 ReActToolLoop 回退逐 chunk 写（旧行为，兼容其它调用方）。
   */
  bufferTextChunk?: (
    sessionId: string,
    messageId: string,
    content: string
  ) => Promise<{ ok: boolean }>;
  /** 冲刷会话缓冲正文（流结束/异常路径显式调用；返回实际 flush 的 chunk 数） */
  flushTextBuffer?: (
    sessionId: string
  ) => Promise<{ ok: boolean; flushed: number }>;
}

/* ===================================================================
 *  ToolLoopInput — 初始化参数
 * =================================================================== */

export interface ToolLoopInput {
  apiMessages: Record<string, unknown>[];
  currentToolCalls: ParsedToolCall[];
  assistantMessage: Message;

  /** P2（08-09）：非流式模式（交互恢复等场景），跳过 yield 输出 */
  nonStreaming?: boolean;

  /** P2（08-09）：交互恢复上下文 */
  interactionContext?: {
    /** 用户答案（用于交互工具恢复） */
    userAnswers: string[];
    /** 交互工具在当前工具列表中的索引（0-based） */
    interactionIdx: number;
  };

  /** P2（08-09）：初始工具调用已执行完毕，首次迭代应跳过工具执行直接调 LLM */
  needsInitialLlmCall?: boolean;
}
