/**
 * 统一存储接口
 * 对标CC源码的sessionStorage.ts，提供统一的会话存储抽象层
 */

import type {
  UnifiedSession,
  UnifiedMessage,
  SessionFilter,
  SessionStats,
  SessionType,
  SessionStatus,
} from '../types/UnifiedSession.js';
import type {
  MessageType,
  MessageRole,
  ContentBlock,
} from '../types/UnifiedMessage.js';

/**
 * 存储类型枚举
 */
export enum StorageType {
  DATABASE = 'database',
  FILESYSTEM = 'filesystem',
  MEMORY = 'memory',
  HYBRID = 'hybrid',
}

/**
 * 存储配置接口
 */
export interface StorageConfig {
  type: StorageType;
  basePath?: string;
  databasePath?: string;
  maxFileSize?: number;
  enableCompression?: boolean;
  /** 定期 compact 触发：追加次数阈值（默认 100）——第 7 条可配置化 */
  appendRewriteInterval?: number;
  /** 定期 compact 触发：累计追加体积阈值（字节，默认 2MB）——长消息会话防文件膨胀 */
  appendRewriteBytes?: number;
  /**
   * 2026-11-18：**单条消息**重复快照字节预算（默认 1MB，`<=0` 关闭）。
   *
   * 同一条消息每被整行追加一次即累计其字节，达预算就触发一次 compact 折叠为一行。
   * 补足 `appendRewriteBytes` 的盲区：一条携带上千 blocks 的消息（≈338 KB/行）在
   * 会话级 2MB 阈值之下仍可堆积多行（真机 `session_mwkthat73b80a6724f`：7 行 / 4.03MB）。
   */
  duplicateAppendBudgetBytes?: number;
  /** P0'（2026-09-18）：历史会话分区目录清单（兼容读多分区聚合）。
   *  缺省时由 FileSystemUnifiedStorage 自动探测（resolveLegacySessionPartitionRoots）。 */
  legacyRoots?: string[];
  /**
   * 多租户 P1（2026-10-21）：是否自动探测历史分区。
   * **租户分区实例必须传 `false`** —— 否则会去扫本机共享的 `sessions/*`，
   * 把别的身份的会话加载进本租户的内存索引。缺省 `true`（本地行为不变）。
   */
  discoverLegacyRoots?: boolean;
}

/**
 * 事务接口
 */
export interface Transaction {
  commit(): Promise<void>;
  rollback(): Promise<void>;
}

/**
 * 消息查询选项
 */
/** 2026-12-26（Phase 35）：会话回收站条目（软删除目录） */
export interface TrashSessionEntry {
  trashId: string;
  sessionId: string;
  deletedAt: number;
  title?: string;
  messageCount?: number;
}

/** 2026-12-26（Phase 35）：回收站恢复结果 */
export interface RestoreTrashResult {
  ok: boolean;
  sessionId: string;
  reason?: 'not_found' | 'already_exists' | 'invalid';
}

export interface UnifiedMessageQueryOptions {
  limit?: number;
  offset?: number;
  startDate?: number;
  endDate?: number;
  types?: MessageType[];
  roles?: MessageRole[];
  parentUuid?: string;
  /**
   * 2026-12-26（Phase 34）：删除路径读取 messageIds 时使用 —— 消息文件缺失按空处理，
   * 不落 `loadMessages:读取消息文件失败` 告警，也不触发 K-6 僵尸自愈（外层正在删除）。
   */
  skipMissingReconciliation?: boolean;
}

/**
 * 统一存储接口
 */
export interface UnifiedSessionStorage {
  // 会话基本操作
  createSession(session: UnifiedSession): Promise<string>;
  getSession(sessionId: string): Promise<UnifiedSession | null>;
  updateSession(session: UnifiedSession): Promise<void>;
  /**
   * L5：轻量 touch 会话活动时间戳（lastActivityAt/updatedAt）并落盘。
   * 返回 false 表示会话不存在（调用方可回退 getSession + updateSession）。
   * 供 sendMessage 等高频写路径合并"读 + 全量更新"双 IO 为一次调用。
   */
  touchSession(sessionId: string): Promise<boolean>;
  deleteSession(sessionId: string): Promise<void>;
  /** #2899：物理清理该会话已软删的回收站条目（回滚产物不可见；可选能力） */
  purgeTrashSession?(sessionId: string): Promise<void>;
  /** 2026-12-26（Phase 35）：列出软删除回收站条目（可选能力，内存存储可缺省） */
  listTrashSessions?(): Promise<TrashSessionEntry[]>;
  /** 2026-12-26（Phase 35）：按 sessionId 恢复最新软删除条目 */
  restoreTrashSession?(
    sessionId: string,
    trashId?: string
  ): Promise<RestoreTrashResult>;
  listSessions(filter?: SessionFilter): Promise<UnifiedSession[]>;
  searchSessions(query: string): Promise<UnifiedSession[]>;

  // 消息操作
  addMessage(sessionId: string, message: UnifiedMessage): Promise<void>;
  getMessages(
    sessionId: string,
    options?: UnifiedMessageQueryOptions
  ): Promise<UnifiedMessage[]>;
  /** #2693：轻量读取消息 id 列表（删除/FTS 清理路径，避免全量反序列化 Message） */
  getMessageIds?(sessionId: string): Promise<string[]>;
  updateMessage(
    sessionId: string,
    messageId: string,
    message: UnifiedMessage
  ): Promise<void>;
  deleteMessage(sessionId: string, messageId: string): Promise<void>;
  searchMessages(sessionId: string, query: string): Promise<UnifiedMessage[]>;

  // 批量操作
  addMessages(sessionId: string, messages: UnifiedMessage[]): Promise<void>;
  deleteMessages(sessionId: string, messageIds: string[]): Promise<void>;

  // 会话统计
  getSessionStats(sessionId?: string): Promise<SessionStats>;
  getSessionMessageCount(sessionId: string): Promise<number>;

  // 事务支持
  beginTransaction(): Promise<Transaction>;

  // 生命周期
  initialize(): Promise<void>;
  close(): Promise<void>;

  // 工具方法
  sessionIdExists(sessionId: string): Promise<boolean>;
  getStorageInfo(): StorageConfig;

  /**
   * P2-4①（2026-11-28）：**投影折叠** —— 把 `messages.jsonl` 中同一 messageId 的重复快照
   * 折叠为一行（不改任何消息内容；读侧本就按 id 反向去重、后写覆盖）。
   *
   * 与"会话内容压缩"（`SessionStorage.compactSession` → `CompactionOrchestrator`）**不是一件事**。
   * 可选实现：内存存储/旧链无投影文件 ⇒ 不实现即 no-op（调用方无需判空）。
   */
  foldMessageProjection?(sessionId: string): Promise<void>;

  /**
   * 2026-12-03（真机 `session_mx750bpp9ba2bf2918`）：**用给定消息集替换投影**（全量重写）。
   *
   * 用途：对话压缩提交后把压缩结果写回投影，否则重启装载仍读全量历史 ⇒ 压缩被撤销。
   * 可选实现：内存存储/旧链无投影文件 ⇒ 不实现即 no-op（调用方无需判空）。
   */
  replaceMessages?(
    sessionId: string,
    messages: UnifiedMessage[]
  ): Promise<void>;
}

/**
 * 存储工厂接口
 */
export interface StorageFactory {
  createStorage(config: StorageConfig): UnifiedSessionStorage;
  getStorageType(): StorageType;
}

/**
 * 创建默认存储配置
 */
export function createDefaultStorageConfig(): StorageConfig {
  return {
    type: StorageType.MEMORY,
    enableCompression: false,
  };
}

/**
 * 创建文件系统存储配置
 */
export function createFileSystemStorageConfig(basePath: string): StorageConfig {
  return {
    type: StorageType.FILESYSTEM,
    basePath,
    enableCompression: true,
    maxFileSize: 50 * 1024 * 1024,
  };
}

/**
 * 获取存储类型名称
 */
export function getStorageTypeName(type: StorageType): string {
  switch (type) {
    case StorageType.DATABASE:
      return 'Database Storage';
    case StorageType.FILESYSTEM:
      return 'File System Storage';
    case StorageType.MEMORY:
      return 'Memory Storage';
    case StorageType.HYBRID:
      return 'Hybrid Storage';
    default:
      return 'Unknown Storage';
  }
}
