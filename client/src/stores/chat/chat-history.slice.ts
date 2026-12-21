/**
 * Chat History Slice — 会话历史与重命名工具函数
 *
 * 无 Zustand 状态字段，仅提供工具函数导出。
 * 被 chat-message.slice 引用（flushSaveBlocks 等）。
 */
import { chatService } from "@/services/chatService";
import { handleClientError } from "@/utils/handleError";
import { createLogger } from "@/utils/logger";
import type { Message } from "@/types";
import type { MessageBlock } from "@/types";
import { dedupeToolCallBlocks } from "./chat-message-shared";

const logger = createLogger("stores:chat:history");

// 会话消息缓存：避免快速切换时重复 fetch
const _sessionMessageCache = new Map<string, Message[]>();
const MAX_CACHED_SESSIONS = 15;

/** 导出供 sessionStore 使用：获取缓存的会话消息（F7：读取时刷新 LRU 顺序，淘汰不再是 FIFO） */
export function _getCachedMessages(sessionId: string): Message[] | null {
  const cached = _sessionMessageCache.get(sessionId) ?? null;
  if (cached !== null) {
    // F7（2026-08-25）：删除后重插，把最近读取的会话移到队尾（LRU 语义）
    _sessionMessageCache.delete(sessionId);
    _sessionMessageCache.set(sessionId, cached);
  }
  return cached;
}

/** 标记会话缓存为 stale（发送新消息后调用） */
export function staleSessionCache(sessionId: string): void {
  _sessionMessageCache.delete(sessionId);
}

/** 写入会话消息缓存（带 LRU 淘汰） */
export function setSessionCache(sessionId: string, messages: Message[]): void {
  if (
    _sessionMessageCache.size >= MAX_CACHED_SESSIONS &&
    !_sessionMessageCache.has(sessionId)
  ) {
    const oldest = _sessionMessageCache.keys().next().value;
    if (oldest) _sessionMessageCache.delete(oldest);
  }
  _sessionMessageCache.set(sessionId, messages);
}

// ─── SaveQueue：防抖持久化 blocks，避免切会话时丢失 ───

export class SaveQueue {
  private _sessionId: string | null = null;
  private _messageId: string | null = null;
  private _blocks: MessageBlock[] | null = null;
  private _timer: ReturnType<typeof setTimeout> | null = null;
  private _isFlushing = false;
  private _flushPromise: Promise<void> | null = null;
  private _hasPending = false;
  private readonly _debounceMs: number;

  constructor(debounceMs: number = 200) {
    this._debounceMs = debounceMs;
  }

  /** 入队待保存（immediate=true 时跳过防抖，直接保存） */
  enqueue(
    sessionId: string,
    messageId: string,
    blocks: MessageBlock[],
    immediate: boolean = false,
  ): void {
    this._sessionId = sessionId;
    this._messageId = messageId;
    // T1.1（2026-08-23）：落盘前对同 toolCallId 的 tool_call 块合并去重，
    // 防止 SSE 层重复发送导致投影 blocks 持续污染（合并保留终态 status/result + 首个非空 arguments）
    // T1.2 诊断：有重复时记录去重统计（[DUP: 前缀），定位重复产生侧
    const rawToolCalls = blocks.filter((b) => b.type === "tool_call");
    if (rawToolCalls.length > 0) {
      const uniqueToolIds = new Set(
        rawToolCalls.map((b) => b.toolCallId || b.toolCall?.id || ""),
      ).size;
      if (rawToolCalls.length !== uniqueToolIds) {
        logger.debug("[DUP:save] tool_call 块去重", {
          messageId,
          rawToolCalls: rawToolCalls.length,
          uniqueToolIds,
        });
      }
    }
    this._blocks = dedupeToolCallBlocks(blocks);
    this._hasPending = true;
    if (immediate) {
      if (this._timer) clearTimeout(this._timer);
      this._timer = null;
      this._doFlush();
      return;
    }
    if (this._timer) clearTimeout(this._timer);
    this._timer = setTimeout(() => this._doFlush(), this._debounceMs);
  }

  /** 立即 flush（会清除防抖 timer，并等待在途 flush 落盘） */
  async flush(): Promise<void> {
    if (this._timer) {
      clearTimeout(this._timer);
      this._timer = null;
    }
    // P2-7（2026-12-20）：等待在途 flush 完成，避免旧中间态 PUT 晚于最终 PUT 覆盖
    // 2026-12-21 根因修复：_doFlush 保证 _flushPromise 一定在任务结算前被赋值、在 finally 清理，
    // 否则残留的已结算 promise 会让本 while 空转（任务结束瞬间浏览器主线程卡死）
    while (this._flushPromise || this._hasPending) {
      if (this._flushPromise) {
        await this._flushPromise;
      } else if (this._hasPending) {
        await this._doFlush();
      }
    }
  }

  private _doFlush(): Promise<void> {
    if (this._flushPromise) return this._flushPromise;
    this._isFlushing = true;
    // 先建 deferred promise 并赋值，再同步启动执行器：
    // 既保持 enqueue(immediate) 立即发起请求的时序，又保证即使执行器同步结束，
    // 也不会出现“finally 先置空、随后又赋值成已结算 promise”的残留（flush 空转根因）。
    let resolveTask!: () => void;
    const task = new Promise<void>((resolve) => {
      resolveTask = resolve;
    });
    this._flushPromise = task;
    void (async () => {
      try {
        while (this._hasPending) {
          if (!this._sessionId || !this._messageId || !this._blocks) {
            // 无效 pending（缺会话/消息/块）：清理掉，避免 flush 等一个永远不会落盘的任务
            this._sessionId = null;
            this._messageId = null;
            this._blocks = null;
            this._hasPending = false;
            break;
          }
          const sid = this._sessionId;
          const mid = this._messageId;
          const blk = this._blocks;
          this._sessionId = null;
          this._messageId = null;
          this._blocks = null;
          this._hasPending = false;
          try {
            await chatService.updateMessageBlocks(
              sid,
              mid,
              blk as unknown as Array<Record<string, unknown>>,
            );
          } catch (err) {
            handleClientError(
              err,
              { module: "stores:chat:history", action: "SaveQueue.flush" },
              "warn",
            );
          }
        }
      } finally {
        this._isFlushing = false;
        this._flushPromise = null;
        resolveTask();
      }
    })();
    return task;
  }

  get hasPending(): boolean {
    return this._hasPending;
  }

  get isFlushing(): boolean {
    return this._isFlushing;
  }

  /** 取消所有待保存操作（流中断时使用） */
  reset(): void {
    if (this._timer) clearTimeout(this._timer);
    this._timer = null;
    this._sessionId = null;
    this._messageId = null;
    this._blocks = null;
    this._hasPending = false;
  }
}

// ─── 全局 SaveQueue 实例（供 flushPendingSaves 使用）───

const _globalSaveQueue = new SaveQueue();

/** 将 blocks 入队到全局 SaveQueue（流式传输中使用） */
export function enqueueSaveBlocks(
  sessionId: string,
  messageId: string,
  blocks: MessageBlock[],
  immediate: boolean = false,
): void {
  _globalSaveQueue.enqueue(sessionId, messageId, blocks, immediate);
}

/** 立即 flush 全局 SaveQueue（切会话时使用） */
export function flushSaveBlocks(): Promise<void> {
  return _globalSaveQueue.flush();
}

/** 全局 SaveQueue 是否有待保存数据 */
export function getHasPendingSave(): boolean {
  return _globalSaveQueue.hasPending;
}

/** Reset 全局 SaveQueue */
export function resetSaveQueue(): void {
  _globalSaveQueue.reset();
}
