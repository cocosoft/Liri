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
 * ResumeCoordinator — 检查点/恢复门面（ChatManager 拆分第 2 步）
 *
 * 从 ChatManager.ts 提取：检查点 CRUD 与最新检查点检索。
 * resumeStream 生成器（深度耦合编排）仍留在 ChatManager，属后续待办。
 */

import { AppError, ErrorCategory, ErrorSeverity } from '@openliri/infra/error';
import { getLogger } from '@openliri/infra/monitoring';
import {
  getSessionGatewayKernelProjectionProvider,
  type SessionProjectionOverlay,
} from '@modules/session';
import { createCheckpointService } from './SessionCheckpointService.js';
import { getLocalSession } from './ChatHelper';
import type {
  ChatSession,
  CreateSessionParams,
} from '@modules/session/types/session.js';
import { DataSessionStatus } from '@openliri/kernel';

const logger = getLogger('chat:services:ResumeCoordinator');

/**
 * ResumeCoordinator 门面依赖
 */
export interface ResumeCoordinatorDeps {
  checkpointService: ReturnType<typeof createCheckpointService>;
  /** 会话内存 Map（与 ChatManager 共享引用） */
  chatSessions: Map<string, ChatSession>;
  /** 回滚兜底创建会话委托 */
  createSession: (params: CreateSessionParams) => Promise<ChatSession>;
  /**
   * F9（SESS-29，2026-12-20）：按 id 加载（冷）会话 —— 回滚到已存在但未载入内存的会话时
   * 不得新建无关的 `Rollback Session`。缺省时回退旧行为（测试替身兼容）。
   */
  loadSession?: (sessionId: string) => Promise<ChatSession | undefined>;
  /** P1-6：回滚结果写回消息投影（事件/存储）；缺省时仍更新内存会话 */
  replaceMessages?: (
    sessionId: string,
    messages: ChatSession['messages']
  ) => Promise<void>;
  /** P1-6：回滚结果持久化会话元数据/标题/状态 */
  persistSession?: (session: ChatSession) => Promise<void>;
  /** C3：回滚时计算事件派生消息的删除墓碑区间（隐藏检查点之后的派生消息） */
  computeDeletedRange?: (
    sessionId: string,
    checkpointMessages: ChatSession['messages']
  ) => Promise<{ startSeq: number; endSeq: number | null } | null>;
}

/**
 * 检查点/恢复门面
 */
export class ResumeCoordinator {
  private readonly checkpointService: ReturnType<
    typeof createCheckpointService
  >;
  private readonly chatSessions: Map<string, ChatSession>;
  private readonly createSessionDelegate: (
    params: CreateSessionParams
  ) => Promise<ChatSession>;
  private readonly loadSessionDelegate?: (
    sessionId: string
  ) => Promise<ChatSession | undefined>;
  private readonly replaceMessagesDelegate?: (
    sessionId: string,
    messages: ChatSession['messages']
  ) => Promise<void>;
  private readonly persistSessionDelegate?: (
    session: ChatSession
  ) => Promise<void>;
  private readonly computeDeletedRangeDelegate?: ResumeCoordinatorDeps['computeDeletedRange'];

  constructor(deps: ResumeCoordinatorDeps) {
    this.checkpointService = deps.checkpointService;
    this.chatSessions = deps.chatSessions;
    this.createSessionDelegate = deps.createSession;
    this.loadSessionDelegate = deps.loadSession;
    this.replaceMessagesDelegate = deps.replaceMessages;
    this.persistSessionDelegate = deps.persistSession;
    this.computeDeletedRangeDelegate = deps.computeDeletedRange;
  }

  /**
   * 从本地缓存获取会话
   */
  private _getLocalSession(
    sessionId: string | null | undefined
  ): ChatSession | undefined {
    return getLocalSession(this.chatSessions, sessionId);
  }

  async createCheckpoint(
    sessionId: string,
    label?: string,
    metadata?: Record<string, unknown>
  ): Promise<string> {
    const session = this._getLocalSession(sessionId);
    if (!session) {
      throw new AppError(
        'Session not found',
        ErrorCategory.EXECUTION,
        ErrorSeverity.HIGH,
        '1004'
      );
    }

    const cp = await this.checkpointService.saveCheckpointWithData(
      sessionId,
      session.messages,
      // P1 修复：合并调用方附加 metadata（如 abortRecovery 标记），
      // 此前仅存 session.metadata，前端 checkAbortRecovery 永远检测不到标记
      { ...session.metadata, ...metadata } as typeof session.metadata,
      session.state,
      label
    );

    return cp.id;
  }

  async listCheckpoints(
    sessionId: string
  ): Promise<import('@modules/session/types/checkpoint').SessionCheckpoint[]> {
    return this.checkpointService.listCheckpoints(sessionId);
  }

  async rollbackToCheckpoint(checkpointId: string): Promise<{
    session: ChatSession;
    diff: import('@modules/session/types/checkpoint').CheckpointDiff;
  }> {
    const checkpoint = await this.checkpointService.getCheckpoint(checkpointId);
    if (!checkpoint) {
      throw new AppError(
        'Checkpoint not found',
        ErrorCategory.EXECUTION,
        ErrorSeverity.HIGH,
        '1005'
      );
    }

    // F9（SESS-29）：先查内存，再按 checkpoint.sessionId 加载冷会话；仅当两者都无
    // 才兜底创建（且沿用 checkpoint.sessionId，不再新建无关的 Rollback Session 并切走当前会话）。
    let session = this._getLocalSession(checkpoint.sessionId);
    if (!session && this.loadSessionDelegate) {
      session = await this.loadSessionDelegate(checkpoint.sessionId);
    }
    if (!session) {
      session = await this.createSessionDelegate({
        title: 'Rollback Session',
        id: checkpoint.sessionId,
      });
    }

    const rollback = await this.checkpointService.rollbackToCheckpoint(
      checkpointId,
      {
        messages: session.messages,
        metadata: session.metadata,
        state: session.state,
      }
    );

    // P1-6（2026-12-22）：把回滚结果真正应用到会话并落盘（此前只算 diff 后丢弃，
    // HTTP 返回成功但消息/metadata/state 全部未变）。
    // C3：事件派生读路径为主源，回滚必须在 metadata 写入删除墓碑隐藏检查点之后的派生消息，
    // 否则刷新后事件会重新派生出已回滚消息。
    const nextMetadata = { ...rollback.metadata } as Record<string, unknown>;
    const deletedRange =
      (await this.computeDeletedRangeDelegate?.(
        session.id,
        rollback.messages
      )) ?? null;
    if (deletedRange) {
      const { addDeletedRange } =
        await import('@modules/session/storage/deletedRanges');
      nextMetadata.deletedMessageRanges = addDeletedRange(
        nextMetadata.deletedMessageRanges as
          | Array<{ startSeq: number; endSeq: number | null }>
          | undefined,
        deletedRange
      );
    }
    const checkpointTitle =
      typeof nextMetadata.title === 'string' && nextMetadata.title.length > 0
        ? nextMetadata.title
        : session.title;
    const updated: ChatSession = {
      ...session,
      title: checkpointTitle,
      messages: rollback.messages,
      metadata: nextMetadata as ChatSession['metadata'],
      state: rollback.state,
      updatedAt: new Date(),
    };
    if (this.replaceMessagesDelegate) {
      await this.replaceMessagesDelegate(updated.id, updated.messages);
    }
    if (this.persistSessionDelegate) {
      await this.persistSessionDelegate(updated);
    }
    // 内核承载会话：回滚墓碑同步追加投影事件快照（仅日志事实源生效；旧链返回 skipped）
    const projectionProvider = getSessionGatewayKernelProjectionProvider();
    if (projectionProvider) {
      const deletedMessageRanges = Array.isArray(
        nextMetadata.deletedMessageRanges
      )
        ? (nextMetadata.deletedMessageRanges as SessionProjectionOverlay['deletedMessageRanges'])
        : [];
      const messageOverrides =
        nextMetadata.messageOverrides &&
        typeof nextMetadata.messageOverrides === 'object'
          ? (nextMetadata.messageOverrides as SessionProjectionOverlay['messageOverrides'])
          : {};
      try {
        const appended = await projectionProvider.appendProjection(updated.id, {
          deletedMessageRanges,
          messageOverrides,
        });
        if (!appended.ok && !appended.skipped) {
          logger.warn(
            '检查点回滚：内核投影事件追加失败（metadata 墓碑仍生效）',
            {
              sessionId: updated.id,
              reason: appended.reason,
            }
          );
        }
      } catch (err) {
        logger.warn('检查点回滚：内核投影事件追加异常（metadata 墓碑仍生效）', {
          sessionId: updated.id,
          error: err instanceof Error ? err.message : String(err),
        });
      }
    }
    this.chatSessions.set(updated.id, updated);

    return {
      session: updated,
      diff: rollback.diff,
    };
  }

  async deleteCheckpoint(checkpointId: string): Promise<void> {
    return this.checkpointService.deleteCheckpoint(checkpointId);
  }

  async getLatestCheckpoint(
    sessionId: string
  ): Promise<
    import('@modules/session/types/checkpoint').SessionCheckpoint | null
  > {
    return this.checkpointService.getLatestCheckpoint(sessionId);
  }
}
