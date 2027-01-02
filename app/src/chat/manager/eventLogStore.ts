// MIT License
// Copyright (c) 2026 190615273@qq.com

/**
 * ChatEventLogStore —— 会话事件日志读取门面与生命周期
 *
 * **来源**：首批提取自 `ChatManager.ts`（D-01/D-03 文件规模债拆分）；
 * 方案与依赖验证见 `.trae/specs/file-size-debt-partition-plan.md` §7。
 *
 * **职责（单一）**：
 *   ① 内核流式事件追加 / 正文缓冲与 flush
 *   ② `turn/end` 单写者幂等登记（`markTurnEnded` / `hasTurnEnded`）
 *
 * **日志 module 名保持 `chat:manager`**：拆分不改变日志口径（行为等价）。
 *
 * **注入依赖**（`ChatEventLogStoreDeps`）：跨簇共享状态（当前会话 ID / 代码上下文 /
 * toolCallSeqMap 及其重建集合）仍归宿主所有，经 getter / 同引用访问 ⇒ 无反向依赖、无环。
 */

import type { LiriEvent } from '@modules/session/types/events';
// 2026-11-24（批次 2）：turn/end 单写者登记下沉为叶子模块（与编排器兜底共用）
import {
  clearTurnSuspended,
  markTurnEnded,
  markTurnSuspended,
} from '../turnEndRegistry';
import { getLogger } from '@openliri/infra/monitoring';
import { handleError } from '@openliri/infra/error';
import {
  EventLogReadStoreBase,
  type AppendStreamEventOptions,
  type ChatEventLogStoreDeps,
  type AppendStreamEventResult,
} from './eventLogReadStore';
export {
  resolveSessionLookupWindow,
  resolveSessionLookupCursor,
  type ChatEventLogStoreDeps,
  type SessionLookupArgs,
  type SessionLookupResult,
  type AppendStreamEventOptions,
  type AppendStreamEventResult,
} from './eventLogReadStore';

const logger = getLogger('chat:manager');

export class ChatEventLogStore extends EventLogReadStoreBase {
  constructor(deps: ChatEventLogStoreDeps) {
    super(deps);
  }

  /**
   * Fix2（2026-09-05）：登记某会话的 `turn/end` 已写（幂等去重依据）。
   *
   * 2026-11-24（批次 2）：登记下沉到叶子模块 `chat/turnEndRegistry` —— 编排器兜底
   * `finalizeStreamFlow` 与本类共用同一份登记，杜绝"管理层写完、兜底再写 canceled"。
   */
  markTurnEnded(sessionId: string, turn: number): void {
    markTurnEnded(sessionId, turn);
  }

  // ─── L5（2026-12-12）：跨挂起回合的「挂起中」登记（与 turn/end 登记互斥） ───
  /** 登记挂起轮（该轮故意不写 turn/end） */
  markTurnSuspended(sessionId: string, turn: number): void {
    markTurnSuspended(sessionId, turn);
  }

  /** 续跑接管 ⇒ 摘掉挂起标记 */
  clearTurnSuspended(sessionId: string, turn: number): void {
    clearTurnSuspended(sessionId, turn);
  }

  /**
   * 优雅退出（2026-09-02）：flush 全部已创建会话的 text-batch 缓冲。
   *
   * 供进程级 SIGTERM/SIGINT 钩子调用（watch 重启/Ctrl+C）——退出前把缓冲正文
   * 落盘为 `assistant/text-batch`，避免 torn-tail / open-turn 与流式正文丢失。
   * 单个失败不抛错（CS03），返回 flush 的 chunk 总数。
   */
  async flushAllPendingEventBuffers(): Promise<number> {
    let flushed = 0;
    for (const [sessionId, buffer] of this._kernelTextBuffers) {
      if (!buffer.hasPending()) continue;
      try {
        flushed += await buffer.flushTextBuffer();
      } catch (err) {
        logger.warn('chat:manager 内核正文缓冲退出 flush 失败', {
          sessionId,
          error: err instanceof Error ? err.message : String(err),
        });
      }
    }
    return flushed;
  }

  /**
   * M1 事件溯源：流式过程中追加事件到 events.jsonl
   *
   * 实现 `ChatOrchestratorHost` 接口，供 `streamMessageFlow` 在每个 chunk yield 前调用。
   * - 失败不阻断流式（CS03）
   * - `session-dir-missing` 视为主动放弃，不告警
   */
  async appendStreamEvent(
    sessionId: string,
    event: LiriEvent,
    options?: AppendStreamEventOptions
  ): Promise<AppendStreamEventResult> {
    // v0.5.0：内核写入为唯一事实源；未注入测试钩子时下方直接返回不可用（无旧事件日志回退）
    const kernelAppend = this.deps?.getKernelStreamAppend?.();
    if (kernelAppend) {
      // 保持 seq 顺序：非正文事件写内核前先 flush 待落盘正文缓冲（正文事件自身不触发递归）
      if (
        event.type !== 'assistant/text-batch' &&
        event.type !== 'assistant/text'
      ) {
        const pendingBuffer = this._kernelTextBuffers.get(sessionId);
        if (pendingBuffer?.hasPending()) {
          await pendingBuffer.flushTextBuffer();
        }
      }
      let kernelResult: AppendStreamEventResult;
      try {
        kernelResult = await kernelAppend(sessionId, event, {
          executionScope: options?.executionScope,
          ...(options?.isNewSession !== undefined
            ? { isNewSession: options.isNewSession }
            : {}),
        });
      } catch (e) {
        await handleError(e, {
          module: 'chat:manager',
          action: 'appendStreamEvent:kernel',
          context: { sessionId, eventType: event.type },
        }).catch(() => {});
        return { ok: false, reason: 'exception', tailSeq: 0 };
      }
      if (kernelResult.ok) {
        this._kernelStreamSessionCache.set(sessionId, true);
      }
      if (
        !kernelResult.ok &&
        kernelResult.reason !== 'STALE_EXECUTION_COMMIT'
      ) {
        logger.warn('chat:manager 新内核流式事件追加失败', {
          sessionId,
          type: event.type,
          reason: kernelResult.reason,
          ...(kernelResult.message ? { message: kernelResult.message } : {}),
          ...(kernelResult.violation
            ? {
                violationCode: kernelResult.violation.code,
                violationSeq: kernelResult.violation.seq,
                violationTurn: kernelResult.violation.turn,
                violationDetail: kernelResult.violation.detail,
              }
            : {}),
        });
      }
      return kernelResult;
    }
    // v0.5.0：内核写入是唯一事实源，不再回退旧事件日志追加路径。
    return {
      ok: false,
      reason: 'KERNEL_STREAM_APPEND_UNAVAILABLE',
      tailSeq: 0,
    };
  }

  /** 统一受校验的事件追加入口（供消息持久化等直接写者复用同一护栏） */
  async appendEventChecked(
    sessionId: string,
    event: LiriEvent
  ): Promise<AppendStreamEventResult> {
    return this.appendStreamEvent(sessionId, event);
  }

  /**
   * A-2①（2026-09-02，v4 §5.2 选项①）：缓冲一条流式正文 chunk（存储层缓冲；
   * 不落盘、不分配 seq；落盘由 `flushStreamEventBuffer` / 读路径自动 flush 驱动）。
   */
  async bufferStreamTextChunk(
    sessionId: string,
    messageId: string,
    content: string
  ): Promise<{ ok: boolean }> {
    try {
      const r = await this.getKernelTextBuffer(sessionId).bufferTextChunk(
        messageId,
        content
      );
      return { ok: r.ok };
    } catch (e) {
      await handleError(e, {
        module: 'chat:manager',
        action: 'bufferStreamTextChunk',
        context: { sessionId, messageId },
      }).catch(() => {});
      return { ok: false };
    }
  }

  /**
   * A-2①：flush 会话全部缓冲正文——按 messageId 聚合为 assistant/text-batch 落盘
   * （F-2 schema），批量失败回退逐 chunk（A-1）。存储层 read/getTailSeq/append
   * 前同样自动 flush（所有权闭环）。
   */
  /**
   * 语义耐久屏障（2026-12-25）：flush 正文缓冲 + 内核写句柄。
   * 与 flushStreamEventBuffer 的“失败不阻断流式”不同，本方法失败必须抛错。
   */
  async flushKernelDurability(sessionId: string): Promise<void> {
    const buffer = this._kernelTextBuffers.get(sessionId);
    if (buffer) await buffer.flushTextBuffer();
    if (this.deps?.flushKernelDurability) {
      await this.deps.flushKernelDurability(sessionId);
    }
  }

  async flushStreamEventBuffer(
    sessionId: string
  ): Promise<{ ok: boolean; flushed: number }> {
    try {
      const buffer = this._kernelTextBuffers.get(sessionId);
      if (!buffer) return { ok: true, flushed: 0 };
      const flushed = await buffer.flushTextBuffer();
      return { ok: true, flushed };
    } catch (e) {
      await handleError(e, {
        module: 'chat:manager',
        action: 'flushStreamEventBuffer',
        context: { sessionId },
      }).catch(() => {});
      return { ok: false, flushed: 0 };
    }
  }

  /**
   * C 阶段（2026-09-02，P1，C 详设 §4）：`session_lookup` 取回实现。
   * 按事件 seq 区间读取（经内核事件读取钩子），格式化为可读原文
   * （assistant/text-batch 经 F-2 语义展开为正文），每页 ≤ 8K 字符（≈2K tokens），
   * 截断点对齐用户轮次边界；nextFromSeq 支持续页。仅限当前会话（跨会话拒绝）。
   */
}
