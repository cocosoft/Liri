/**
 * 阶段 P3（2026-12-22）：SessionGateway 内核读取钩子与全局只读提供器注册。
 *
 * 全局提供器由 app 启动装配注册（懒构造内核运行时）；未注册或提供器返回 null 时
 * SessionGateway 继续走旧存储，行为零变化。
 */
import type { UnifiedMessage } from '../types/UnifiedMessage.js';
import type { LiriEvent } from '../types/events.js';
import type {
  UnifiedSession,
  SessionFilter,
  SessionStats,
} from '../types/UnifiedSession.js';
import type { LiteSessionSummary } from './LiteSessionLister.js';
import type {
  FTSSearchMeta,
  FTSSearchResult,
} from '../persistence/ftsTypes.js';
import type { SessionProjectionOverlay } from '../kernel/SessionMessageProjectionOverlay.js';
import type { TrashSessionEntry } from '../storage/UnifiedStorage.js';

export interface SessionGatewayKernelRead {
  getMessages?: (
    sessionId: string,
    options?: { limit?: number; offset?: number }
  ) => Promise<UnifiedMessage[] | null>;
  /** 返回内核会话列表（null 表示未启用/回退旧存储） */
  listSessions?: (filter?: SessionFilter) => Promise<UnifiedSession[] | null>;
  /** 返回内核轻量会话摘要（null 表示未启用/回退旧存储） */
  listLiteSessions?: () => Promise<LiteSessionSummary[] | null>;
  /** 按关键词搜索内核会话（null 表示未启用/回退旧存储） */
  searchSessions?: (query: string) => Promise<UnifiedSession[] | null>;
  /** 搜索内核消息全文（null 表示未启用/回退旧 FTS） */
  searchMessagesFTS?: (
    query: string,
    options?: {
      sessionId?: string;
      limit?: number;
      allowedSessionIds?: Set<string>;
    }
  ) => Promise<{
    results: FTSSearchResult[];
    meta: FTSSearchMeta;
  } | null>;
  /** 删除内核会话数据（幂等；硬删除路径调用，失败上抛由网关 fail-closed） */
  deleteSession?: (sessionId: string) => Promise<void>;
  /** #2895：软删除内核会话数据到内核回收站（用户删除会话时优先于硬删） */
  trashSession?: (sessionId: string) => Promise<void>;
  /** #2895：从内核回收站恢复会话数据（返回是否恢复；无内核条目时返回 false） */
  restoreTrashSession?: (
    sessionId: string,
    trashId?: string
  ) => Promise<boolean>;
  /** #2917：列出内核回收站条目（供网关与 legacy 回收站合并展示） */
  listTrashSessions?: () => Promise<TrashSessionEntry[]>;
  /** 读取内核承载会话的完整事件日志（null 表示未启用/非内核事实源，回退旧日志） */
  readSessionEvents?: (sessionId: string) => Promise<LiriEvent[] | null>;
  /** 读取内核会话当前格式 generation（null 表示未启用/不存在） */
  readSessionGeneration?: (sessionId: string) => Promise<number | null>;
  /** 读取内核会话当前事件日志大小（null/缺省表示未知） */
  readSessionSizeBytes?: (sessionId: string) => Promise<number | null>;
  /** 该会话是否由内核承载（用于搜索结果去重：内核会话不返回陈旧旧索引命中） */
  isKernelSession?: (sessionId: string) => Promise<boolean>;
  /** 旧存储缺失时的内核会话元数据兜底读取（内核-only/迁移无 session.json 场景） */
  getSession?: (sessionId: string) => Promise<UnifiedSession | null>;
  /** 会话统计（内核投影计数；null = 未启用/回退旧存储） */
  getSessionStats?: (sessionId?: string) => Promise<SessionStats | null>;
  /** 读取旧 session.json 中的读时投影覆盖（删除墓碑/消息编辑；兼容桥） */
  readProjectionOverlay?: (
    sessionId: string
  ) => Promise<SessionProjectionOverlay | null>;
}

type KernelReadProvider = () => SessionGatewayKernelRead | null;

let globalProvider: KernelReadProvider | null = null;

export function setSessionGatewayKernelReadProvider(
  provider: KernelReadProvider | null
): void {
  globalProvider = provider;
}

export function getSessionGatewayKernelReadProvider(): SessionGatewayKernelRead | null {
  if (!globalProvider) return null;
  try {
    return globalProvider();
  } catch {
    // @ignore-catch — 读取提供器异常不阻断旧链读取
    return null;
  }
}
