/**
 * 事件文件被重写/截断后的 tail + idx 状态失效（Issue #2787）。
 *
 * 隔离重写会摘除任意位置的行，原 `events.idx` 的 byteOffset 整体失效；
 * 必须同时删除磁盘 .idx 并重置内存索引状态，避免后续分页 seek 错位。
 */
import { promises as fs } from 'node:fs';
import { getLogger } from '@openliri/infra/monitoring/logs/Logger';
import type { EventIdxEntry } from './eventLogStorageTypes';

export interface EventLogRepairState {
  tailSeq: number;
  tailSeqInitialized: boolean;
  maxTurn: number | null;
  tailFirstSeq: number;
  eventCountCache: { tailSeq: number; count: number } | null;
  idxEntries: EventIdxEntry[];
  idxLoaded: boolean;
  idxEntriesLoaded: boolean;
  idxTailSeq: number;
  idxBytesTotal: number;
  idxBatchStartSeq: number;
  idxBatchStartOffset: number;
  idxBatchCount: number;
  readBoundary: { afterSeq: number; byteOffset: number } | null;
}

export async function resetEventLogTailAndIdx(
  state: EventLogRepairState,
  idxFilePath: string,
  sessionId: string
): Promise<void> {
  state.tailSeq = 0;
  state.tailSeqInitialized = false;
  state.maxTurn = null;
  state.tailFirstSeq = 0;
  state.eventCountCache = null;
  state.idxEntries = [];
  state.idxLoaded = false;
  state.idxEntriesLoaded = false;
  state.idxTailSeq = 0;
  state.idxBytesTotal = 0;
  state.idxBatchStartSeq = 0;
  state.idxBatchStartOffset = 0;
  state.idxBatchCount = 0;
  state.readBoundary = null;
  try {
    await fs.rm(idxFilePath, { force: true });
  } catch (err) {
    getLogger('session:event-log').warn('event-log: 失效 events.idx 失败', {
      sessionId,
      idxFilePath,
      error: err instanceof Error ? err.message : String(err),
    });
  }
}
