// MIT License
// Copyright (c) 2026 190615273@qq.com

/**
 * 轻量会话摘要类型（v0.5.0 起 lite 列表由 kernel LITE 索引 + metadata sidecar 提供，
 * 旧 legacy 目录扫描与孤儿目录清理已退休）。
 */
export interface LiteSessionSummary {
  id: string;
  title?: string;
  status?: string;
  updatedAt?: string;
  /** 2026-10-31（隔离 P2）：作用域字段，供 `/v1/sessions?lite=true` 过滤 */
  moduleType?: string;
  projectId?: string;
  /** 2026-11-03：历史会话只有它时用于反推 `projectId` / `moduleType` */
  workspaceId?: string;
  /** #2423：归档/分区/已读投影 */
  archivedAt?: string;
  section?: string;
  lastReadAt?: number;
}
