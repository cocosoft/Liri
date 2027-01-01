/**
 * 会话读时投影覆盖（删除墓碑 + 消息编辑覆盖）。
 *
 * 原始事件保持不可变；读取覆盖（删除墓碑/消息编辑）保存在会话 metadata/sidecar 中，
 * 新内核影子扫描与兼容读路径必须应用同一投影，避免把已删除/已改写内容
 * 重新暴露给影子门禁或搜索/列表读取。
 */
import fs from 'fs/promises';
import { getLogger } from '@openliri/infra/monitoring';
import {
  addDeletedRange,
  isSeqInDeletedRanges,
  type DeletedSeqRange,
} from '../storage/deletedRanges';
import {
  applyMessageOverrides,
  type MessageOverrideMap,
} from '../storage/messageOverrides';
import type { LiriEvent } from '../types/events';

const logger = getLogger('session:kernel:projectionOverlay');

export interface SessionProjectionOverlay {
  deletedMessageRanges?: DeletedSeqRange[];
  messageOverrides?: MessageOverrideMap;
}

export function applySessionProjectionOverlay<
  T extends { id: string; lastEventSeq?: number; blocks?: unknown },
>(messages: readonly T[], overlay?: SessionProjectionOverlay | null): T[] {
  if (!overlay) return [...messages];
  let visible = [...messages];
  if (overlay.deletedMessageRanges?.length) {
    visible = visible.filter(
      (message) =>
        !isSeqInDeletedRanges(
          message.lastEventSeq,
          overlay.deletedMessageRanges
        )
    );
  }
  return applyMessageOverrides(visible, overlay.messageOverrides);
}

/**
 * 提取事件日志中最新一条 `session/message_projection` 快照（完整快照，后者覆盖前者）。
 */
export function extractSessionProjectionOverlayFromEvents(
  events: readonly LiriEvent[]
): SessionProjectionOverlay | null {
  for (let i = events.length - 1; i >= 0; i--) {
    const event = events[i];
    if (event.type !== 'session/message_projection') continue;
    const data = event.data as {
      deletedMessageRanges?: unknown;
      messageOverrides?: unknown;
    };
    const deletedMessageRanges = Array.isArray(data.deletedMessageRanges)
      ? (data.deletedMessageRanges as DeletedSeqRange[])
      : [];
    const messageOverrides =
      data.messageOverrides && typeof data.messageOverrides === 'object'
        ? (data.messageOverrides as MessageOverrideMap)
        : {};
    return { deletedMessageRanges, messageOverrides };
  }
  return null;
}

/**
 * 合并投影覆盖快照：删除墓碑取并集（区间归并），编辑覆盖后写优先。
 * 用于事件事实源与旧 metadata 兼容桥合并（事件日志不因 metadata 缺失而丢失旧覆盖）。
 */
export function mergeSessionProjectionOverlays(
  base?: SessionProjectionOverlay | null,
  next?: SessionProjectionOverlay | null
): SessionProjectionOverlay {
  let ranges: DeletedSeqRange[] = [...(base?.deletedMessageRanges ?? [])];
  for (const range of next?.deletedMessageRanges ?? []) {
    ranges = addDeletedRange(ranges, range);
  }
  return {
    deletedMessageRanges: ranges,
    messageOverrides: {
      ...(base?.messageOverrides ?? {}),
      ...(next?.messageOverrides ?? {}),
    },
  };
}

/**
 * 从旧会话 `session.json` 读取 metadata 中的读时投影覆盖（缺省/无覆盖返回 null）。
 */
export async function readSessionProjectionOverlayFromMetadataFile(
  metadataPath: string
): Promise<SessionProjectionOverlay | null> {
  let raw: string;
  try {
    raw = await fs.readFile(metadataPath, 'utf-8');
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === 'ENOENT') return null;
    throw err;
  }
  try {
    const parsed = JSON.parse(raw) as { metadata?: unknown };
    const metadata =
      parsed && typeof parsed === 'object' ? parsed.metadata : undefined;
    if (!metadata || typeof metadata !== 'object') return null;
    const record = metadata as Record<string, unknown>;
    const overlay: SessionProjectionOverlay = {
      ...(Array.isArray(record.deletedMessageRanges)
        ? {
            deletedMessageRanges:
              record.deletedMessageRanges as SessionProjectionOverlay['deletedMessageRanges'],
          }
        : {}),
      ...(record.messageOverrides && typeof record.messageOverrides === 'object'
        ? {
            messageOverrides:
              record.messageOverrides as SessionProjectionOverlay['messageOverrides'],
          }
        : {}),
    };
    return overlay.deletedMessageRanges || overlay.messageOverrides
      ? overlay
      : null;
  } catch (err) {
    logger.warn('session.json 无法解析，忽略读时投影覆盖', {
      metadataPath,
      error: err instanceof Error ? err.message : String(err),
    });
    return null;
  }
}
