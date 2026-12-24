/**
 * compact 后一致性校验定位（2026-08-14 自 FileSystemUnifiedStorage 外移）：
 * 磁盘行数 != 内存消息数时，按消息 id 对比两侧，定位差异。
 */
import { getLogger } from '@openliri/infra/monitoring';
import type { UnifiedMessage } from '../types/UnifiedMessage.js';

const logger = getLogger('session:storage');

export function diffDiskVsMemory(
  sessionId: string,
  diskLines: string[],
  memoryMsgs: UnifiedMessage[]
): {
  duplicatedIds: Array<{ id: string; count: number }>;
  missingIds: string[];
  orphanIds: string[];
} {
  const diskCount = new Map<string, number>();
  for (const line of diskLines) {
    try {
      const msg = JSON.parse(line) as UnifiedMessage;
      diskCount.set(msg.id, (diskCount.get(msg.id) ?? 0) + 1);
    } catch (badLineErr) {
      logger.warn('消息行解析失败，坏行不计入去重统计', {
        sessionId,
        error:
          badLineErr instanceof Error ? badLineErr.message : String(badLineErr),
      });
    }
  }
  const memoryIds = new Set(memoryMsgs.map((m) => m.id));
  return {
    duplicatedIds: [...diskCount.entries()]
      .filter(([, count]) => count > 1)
      .map(([id, count]) => ({ id, count })),
    missingIds: [...memoryIds].filter((id) => !diskCount.has(id)),
    orphanIds: [...diskCount.keys()].filter((id) => !memoryIds.has(id)),
  };
}
