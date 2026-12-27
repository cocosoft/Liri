/**
 * StreamPipeline 上下文/截断记录类型与文本辅助（P2 切片 17 / issue #1570 自 StreamPipeline.ts 抽出）
 */ import type { MessageProjectionEvent } from '../manager/messageProjection';
import type { ChatSession } from '@modules/session/types/session.js';
import type {
  Message,
  StreamMessageOptions,
} from '@modules/session/types/message.js';
import type { LiriEventMap } from '@modules/session/types/eventPayloads.js';
import type { ChatResponse, ChatMessage, ToolDefinition } from '@modules/ai';
import type { ImageContextService } from '../services/ImageContextService.js';

/**
 * S4/B3（2026-11-30，INV-EC-B3）：一次上下文截断的可对账记录。
 *
 * 由 `_truncateApiMessages` 产出、`compactContext()` 透出；流式路径
 * （`streamMessageFlow`）据此落 `context/compaction{phase:'truncated'}` 事件——
 * 修复前截断只有 `logger.debug('截断消息')`，用户与模型都无法知道"丢了几条、丢了多少 token"。
 */
export interface ContextTruncationRecord {
  /** 实际丢弃的消息条数 */
  droppedMessages: number;
  /** 截断前 token（与 afterTokens 同一估值器，可直接相减） */
  beforeTokens: number;
  /** 截断后 token */
  afterTokens: number;
  /** 归因（写入事件的 `truncateReason`） */
  reason: NonNullable<LiriEventMap['context/compaction']['truncateReason']>;
}

/** 消息内容 → 保留度探针用纯文本（非字符串按 JSON 展平；空 ⇒ ''） */
export function messageText(message: unknown): string {
  const content = (message as { content?: unknown } | null | undefined)
    ?.content;
  if (typeof content === 'string') return content;
  if (content === undefined || content === null) return '';
  return JSON.stringify(content);
}

/* ===================================================================
 *  PipelineContext — 管线共享上下文
 * =================================================================== */

export interface PipelineContext {
  content: string;
  session: ChatSession;
  options?: StreamMessageOptions;
  imageContextService: ImageContextService;
  llmClient: {
    chat(
      messages: ChatMessage[],
      options?: Record<string, unknown>
    ): Promise<ChatResponse>;
    streamMessage(
      messages: ChatMessage[],
      options: Record<string, unknown>
    ): AsyncGenerator<
      string | import('@modules/ai').ThinkingProviderChunk,
      ChatResponse
    >;
    getProviderId(): string;
    /**
     * provider 级默认模型（纯读；2026-09-27 用于发送前解析"本轮实际会用的模型"）。
     * 可选：测试替身可不实现 ⇒ 解析链自动跳过该步。
     */
    getConfiguredModel?: () => string | undefined;
  };
  activeClient: PipelineContext['llmClient'];
  unifiedTracker: {
    resetStreamTokens(): void;
    recordCompaction(before: number, after: number): void;
  };
  hookChainManager: {
    execute(domain: string, payload: Record<string, unknown>): Promise<void>;
  };
  extractFilePathsFromText: (text: string) => string[];
  /** S0（2026-12-11）：只投递投影事件（写盘细节由订阅者决定） */
  emitMessageProjection: (event: MessageProjectionEvent) => Promise<void>;
  /**
   * 用量记账（P2-2，2026-09-23：新增可选 `requestId` 透传，**不改用量字段口径**）。
   * `requestId` = 同请求 `request/start` 的 seq ⇒ 用量条与延迟条可归并为同一请求区间；
   * 缺省（工具轮 / 非流式路径等拿不到时）**不写**该字段。
   *
   * 债四「换算接线」（2026-10-13）：新增可选 `model`（本轮实际模型）⇒ 供**金额**台账
   * （`usedUsd`）取价换算；缺失 ⇒ 只记 token、不记金额（**不臆造金额**）。
   */
  recordChatResponseUsage: (
    sessionId: string,
    usage: unknown,
    requestId?: number,
    model?: string
  ) => void;
  extractMemoryFromChat: (
    userMsg: string,
    aiMsg: string,
    sessionId: string
  ) => Promise<void>;
  messageService: {
    createAssistantMessage(
      content: string,
      opts: { sessionId: string; id?: string }
    ): Message;
  };

  // 管线中间数据
  apiMessages: Record<string, unknown>[];
  toolDefinitions: ToolDefinition[];
  accumulatedContent: string;
  finalResponse: ChatResponse | null;
  /**
   * 本次请求的 requestId（= 同请求 `request/start` 的 seq）。
   * 由 `streamMessageFlow` 在 `recordUsage()` 前赋值（与 `finalResponse` 同一手法）；
   * 缺省 ⇒ 用量条不带 requestId（旧行为，读端视为无可配对区间）。
   */
  requestId?: number;
  assistantMessage?: Message;
}
