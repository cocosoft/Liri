/**
 * UnifiedStorageAdapter
 * 桥接 UnifiedSessionStorage（Gateway 使用）与 SessionStorage（SessionStore/SessionPruner 使用）
 * 实现旧的 SessionStorage 接口，内部将调用委托给 UnifiedSessionStorage
 */

import { SessionType, SessionStatus } from '../types/UnifiedSession.js';
import type { UnifiedSession } from '../types/UnifiedSession.js';
import type {
  UnifiedMessage,
  MessageType as UnifiedMsgType,
  MessageRole,
} from '../types/UnifiedMessage.js';
import type {
  UnifiedSessionStorage,
  UnifiedMessageQueryOptions,
} from './UnifiedStorage.js';

import { Session } from '../models/Session.js';
import { SessionMessage } from '../models/SessionMessage.js';
import { SessionMetadata } from '../models/SessionMetadata.js';
import { SessionState } from '../models/SessionState.js';
import type {
  SessionStorage,
  MessageLoadOptions,
  SessionListOptions,
} from '../SessionStorage.js';
import { getLogger } from '@openliri/infra/monitoring';
import { AppError, ErrorCategory, ErrorSeverity } from '@openliri/infra/error';

const logger = getLogger('session:storage:adapter');

/**
 * 将旧 Session（含 Date 类型）转换为 UnifiedSession（number 时间戳）
 */
function toUnifiedSession(old: Session): UnifiedSession {
  const statusMap: Record<string, SessionStatus> = {
    active: SessionStatus.ACTIVE,
    paused: SessionStatus.PAUSED,
    ended: SessionStatus.ENDED,
    archived: SessionStatus.ARCHIVED,
    idle: SessionStatus.IDLE,
    running: SessionStatus.RUNNING,
    error: SessionStatus.ERROR,
  };

  return {
    id: old.id,
    type: SessionType.LOCAL,
    createdAt:
      old.createdAt instanceof Date ? old.createdAt.getTime() : Date.now(),
    updatedAt:
      old.updatedAt instanceof Date ? old.updatedAt.getTime() : Date.now(),
    lastActivityAt:
      old.updatedAt instanceof Date ? old.updatedAt.getTime() : Date.now(),
    status: statusMap[old.state?.currentState] ?? SessionStatus.ACTIVE,
    metadata: {
      title: old.metadata?.title ?? '',
      tags: old.metadata?.tags ?? [],
      mode: old.metadata?.mode ?? 'default',
    },
  };
}

/**
 * 将 UnifiedSession 转换为旧 Session（含 Date 类型）
 */
function toOldSession(unified: UnifiedSession): Session {
  // 2027-01-01 issue #2864：loadSession 的 metadata 需要保留 owner/projectId 等字段
  // （SessionPruner 按 owner 过滤并传给剪枝清理端口），使用统一 fromJSON 透传，
  // 不再只保留 title/tags/mode。
  const metadata = SessionMetadata.fromJSON(unified.metadata);

  // H1 修复（2026-08-13）：补全 IDLE/RUNNING/ERROR 映射——原实现仅映射
  // ACTIVE/PAUSED/ENDED/ARCHIVED，其余状态全部落入 'active' 分支，导致
  // 持久化 status=IDLE 的会话被误读为 active（SessionSupervisor 空闲回收
  // 永不命中——"意外安全"但语义错误）。补全后状态双向映射对称。
  const statusMap: Record<string, string> = {
    [SessionStatus.ACTIVE]: 'active',
    [SessionStatus.PAUSED]: 'paused',
    [SessionStatus.ENDED]: 'ended',
    [SessionStatus.ARCHIVED]: 'archived',
    [SessionStatus.IDLE]: 'idle',
    [SessionStatus.RUNNING]: 'running',
    [SessionStatus.ERROR]: 'error',
  };

  const state = new SessionState(statusMap[unified.status] ?? 'active');

  return new Session(
    unified.id,
    metadata,
    state,
    [],
    new Date(unified.createdAt),
    new Date(unified.updatedAt)
  );
}

/**
 * 将旧 SessionMessage 转换为 UnifiedMessage
 */
function toUnifiedMessage(
  sessionId: string,
  msg: SessionMessage
): UnifiedMessage {
  const typeMap: Record<string, UnifiedMsgType> = {
    user: 'user' as UnifiedMsgType,
    assistant: 'assistant' as UnifiedMsgType,
    system: 'system' as UnifiedMsgType,
    tool: 'tool_use' as UnifiedMsgType,
  };

  const roleMap: Record<string, MessageRole> = {
    user: 'user' as MessageRole,
    assistant: 'assistant' as MessageRole,
    system: 'system' as MessageRole,
    tool: 'tool' as MessageRole,
  };

  return {
    id: msg.id,
    sessionId,
    type: typeMap[msg.type] ?? ('user' as UnifiedMsgType),
    role: roleMap[msg.type] ?? ('user' as MessageRole),
    content: msg.content,
    timestamp:
      msg.createdAt instanceof Date ? msg.createdAt.getTime() : Date.now(),
    parentUuid: msg.parentId,
    metadata: msg.toolResult ? { toolCallId: msg.id, toolName: '' } : undefined,
  };
}

/**
 * 将 UnifiedMessage 转换为旧 SessionMessage
 */
function toOldSessionMessage(msg: UnifiedMessage): SessionMessage {
  const typeMap: Record<string, string> = {
    user: 'user',
    assistant: 'assistant',
    system: 'system',
    tool_use: 'tool',
    tool_result: 'tool',
    progress: 'assistant',
    embedding: 'system',
    error: 'system',
  };

  const contentStr =
    typeof msg.content === 'string' ? msg.content : JSON.stringify(msg.content);

  return new SessionMessage(
    msg.id,
    typeMap[msg.type] as any,
    contentStr,
    new Date(msg.timestamp),
    msg.parentUuid
  );
}

/**
 * 统一存储适配器
 * 将 UnifiedSessionStorage 适配为旧的 SessionStorage 接口
 */
export class UnifiedStorageAdapter implements SessionStorage {
  private storage: UnifiedSessionStorage;

  constructor(storage: UnifiedSessionStorage) {
    this.storage = storage;
  }

  async saveSession(session: Session): Promise<void> {
    const unified = toUnifiedSession(session);
    const exists = await this.storage.sessionIdExists(session.id);
    if (exists) {
      await this.storage.updateSession(unified);
    } else {
      await this.storage.createSession(unified);
    }
  }

  async loadSession(sessionId: string): Promise<Session | null> {
    const unified = await this.storage.getSession(sessionId);
    if (!unified) return null;
    return toOldSession(unified);
  }

  async saveMessage(sessionId: string, message: SessionMessage): Promise<void> {
    const unified = toUnifiedMessage(sessionId, message);
    await this.storage.addMessage(sessionId, unified);
  }

  async loadMessages(
    sessionId: string,
    options?: MessageLoadOptions
  ): Promise<SessionMessage[]> {
    const queryOptions: UnifiedMessageQueryOptions = {};
    if (options?.limit) queryOptions.limit = options.limit;
    if (options?.offset) queryOptions.offset = options.offset;
    if (options?.since) queryOptions.startDate = options.since.getTime();
    if (options?.until) queryOptions.endDate = options.until.getTime();
    // KB-ADAPTER-TYPES（2026-08-29）：options.types 此前被静默丢弃——按消息类型
    // 过滤的旧链调用方拿到全量消息。补透传（旧接口 string[]，底层按 MessageType 匹配）
    if (options?.types?.length) {
      queryOptions.types = options.types as UnifiedMsgType[];
    }

    const unifiedMessages = await this.storage.getMessages(
      sessionId,
      queryOptions
    );
    return unifiedMessages.map(toOldSessionMessage);
  }

  /**
   * ⚠️ **已知有损的旧链接口**（2026-10-16 取证，台账 `SESSION-ADAPTER-METADATA-BRIDGE`）：
   *
   * 本方法与下面的 `loadMetadata` **只透传 `title` / `tags` / `mode`** —— 因为旧 `Session` 模型的
   * 元数据形状只有这三个字段。后果：`pinned` / `workMode` / `tokenUsage` / `toolProfile` 等
   * **新链字段不会经此桥往返**（新链自身的落盘走 `UnifiedSessionStorage`，原样写 `UnifiedSession`
   * JSON、无字段白名单 ⇒ **不受影响**）。
   *
   * **为什么保持现状（不补字段、也不删）**：
   * - 取证：`SessionStore.loadMetadata` / `saveMetadata` 在 `app/src` **零生产调用**（全仓唯一
   *   调用点是 `app/tests/session/SessionStore.test.ts` 的往返锁）；`SessionFactory` 全仓**零实例化**
   *   （旧链 `@deprecated`）且其 storage 默认是 `MemoryStorage` 而非本适配器；仍在使用的
   *   `SessionManagerAdapter` 走的旧 `SessionManager` 接口**不含 metadata 方法**
   *   ⇒ **本桥当前无生产消费者**（属"活代码里的死面"）。
   * - 因此"补全字段"是无消费者的改动（YAGNI）；而"删除"属 CD07 关键域（会话存储）**不得**以
   *   "静态无引用"为依据。
   *
   * 🔁 若将来要让**旧接口**真正承载完整元数据（例如新代码开始经 `SessionStore.loadMetadata` 读元数据）：
   * 应改为**通用字段透传**（`{...metadata}` 全量 + 由 `SessionMetadata.fromJSON` 统一收敛），
   * 而不是在此逐个补字段 —— 后者正是"字段白名单漂移"的复发形态（同 `models/SessionMetadata.ts`
   * 的 `toJSON` 白名单，见台账 `TOOLVIS-P4B-TOOLPROFILE`）。
   */
  async saveMetadata(
    sessionId: string,
    metadata: SessionMetadata
  ): Promise<void> {
    const session = await this.storage.getSession(sessionId);
    if (session) {
      session.metadata = {
        ...session.metadata,
        title: metadata.title,
        tags: metadata.tags,
        mode: metadata.mode,
      };
      await this.storage.updateSession(session);
    }
  }

  /** ⚠️ 有损桥：只还原 `title` / `tags` / `mode`（原因与取证见上方 `saveMetadata` 的头注） */
  async loadMetadata(sessionId: string): Promise<SessionMetadata | null> {
    const session = await this.storage.getSession(sessionId);
    if (!session) return null;

    const { SessionMetadata } =
      require('../models/SessionMetadata.js') as typeof import('../models/SessionMetadata.js');
    return SessionMetadata.fromJSON({
      title: session.metadata?.title ?? '',
      tags: session.metadata?.tags ?? [],
      mode: session.metadata?.mode ?? 'default',
    });
  }

  async purgeTrashSession(sessionId: string): Promise<void> {
    await this.storage.purgeTrashSession?.(sessionId);
  }

  async deleteSession(sessionId: string): Promise<void> {
    logger.debug('deleteSession:桥接 UnifiedSessionStorage（旧接口 → 新链）', {
      sessionId,
    });
    await this.storage.deleteSession(sessionId);
  }

  async listSessions(options?: SessionListOptions): Promise<string[]> {
    const sessions = await this.storage.listSessions();
    let result = sessions;

    if (options?.since) {
      const since = options.since.getTime();
      result = result.filter((s) => s.updatedAt >= since);
    }
    if (options?.until) {
      const until = options.until.getTime();
      result = result.filter((s) => s.updatedAt <= until);
    }
    if (options?.tags?.length) {
      result = result.filter((s) =>
        options.tags!.some((tag) => s.metadata?.tags?.includes(tag))
      );
    }
    if (options?.mode) {
      result = result.filter((s) => s.metadata?.mode === options.mode);
    }

    if (options?.offset) {
      result = result.slice(options.offset);
    }
    if (options?.limit) {
      result = result.slice(0, options.limit);
    }

    return result.map((s) => s.id);
  }

  async sessionExists(sessionId: string): Promise<boolean> {
    return this.storage.sessionIdExists(sessionId);
  }

  async compactSession(sessionId: string): Promise<void> {
    // KB-ADAPTER-COMPACT（2026-08-29）：原实现"删除最早一半消息"是数据破坏性操作
    // （物理删除无 .trash/.bak 回收，会话历史被静默砍半且无恢复路径）。
    // UnifiedSessionStorage 接口无 compact 能力，底层 FileSystemUnifiedStorage 已按
    // 追加阈值（appendRewriteInterval/appendRewriteBytes）自动 compact + 加载时
    // 反向去重。M3（2026-09-17）：由静默 no-op 降级改为显式抛错——调用方不再误以为
    // 压缩已生效。真正的会话压缩走 ChatManager.compactSession → CompactionOrchestrator
    // （Tier1/2/3），本适配层无独立 compact 能力，显式失败优于静默吞掉。
    const count = (await this.storage.getMessages(sessionId)).length;
    throw new AppError(
      'UnifiedStorageAdapter 无独立 compact 能力：会话压缩请走 CompactionOrchestrator（ChatManager.compactSession），底层自动管理压缩已由 FileSystemUnifiedStorage 追加阈值处理',
      ErrorCategory.OPERATION,
      ErrorSeverity.MEDIUM,
      'UNSUPPORTED_OPERATION',
      { sessionId, messageCount: count }
    );
  }

  /**
   * P2-4①（2026-11-28）：投影折叠转发 —— 与上面的 `compactSession`（内容压缩，
   * 显式不支持）**不是一件事**：这里只让底层回收 `messages.jsonl` 的重复快照行。
   * 底层未实现（内存存储/旧链）即 no-op。
   */
  async foldMessageProjection(sessionId: string): Promise<void> {
    await this.storage.foldMessageProjection?.(sessionId);
  }
}
