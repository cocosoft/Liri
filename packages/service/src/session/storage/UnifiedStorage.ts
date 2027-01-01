/**
 * 会话类型/配置契约（v0.5.0：旧统一存储实现已退休，仅保留仍被引用的类型）。
 */

export enum StorageType {
  DATABASE = 'database',
  FILESYSTEM = 'filesystem',
  MEMORY = 'memory',
  HYBRID = 'hybrid',
}

export interface StorageConfig {
  type: StorageType;
  basePath?: string;
  databasePath?: string;
  maxFileSize?: number;
  enableCompression?: boolean;
}

/** 会话回收站条目 */
export interface TrashSessionEntry {
  trashId: string;
  sessionId: string;
  deletedAt: number;
  title?: string;
  messageCount?: number;
}

/** 回收站恢复结果 */
export interface RestoreTrashResult {
  ok: boolean;
  sessionId: string;
  reason?: 'not_found' | 'already_exists' | 'invalid';
}
