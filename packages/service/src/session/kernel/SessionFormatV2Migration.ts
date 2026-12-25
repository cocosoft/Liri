import type { LiriEvent } from '../types/events';
import { defineSessionFormatMigration } from './SessionFormatChain';

/**
 * 2026-12-25：格式 v2 生产迁移（旧代 v1 → 当前逻辑 v2）。
 *
 * v2 语义：显式化事件信封 schemaVersion（缺失补 1），保持 seq/sessionId/data 与
 * 未知扩展字段逐字不动；仅做无损规范化，不重写内容、不丢扩展字段。
 */
export const SESSION_FORMAT_V2_GENERATION = 2 as const;

export const SESSION_FORMAT_V1_TO_V2 = defineSessionFormatMigration({
  name: 'v1-to-v2-envelope-normalize',
  fromGeneration: 1,
  toGeneration: 2,
  migrateEvent(event: LiriEvent): LiriEvent {
    const current = event as LiriEvent & { schemaVersion?: number };
    if (current.schemaVersion === 1) return event;
    return { ...event, schemaVersion: 1 } as LiriEvent;
  },
});

export const SESSION_FORMAT_V2_MIGRATIONS = [
  SESSION_FORMAT_V1_TO_V2,
] as const;
