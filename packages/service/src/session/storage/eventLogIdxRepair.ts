/**
 * `events.idx` 断档修复（Issue #2790）。
 *
 * 索引批量状态只在内存、部分批未落盘时进程退出 ⇒ 重启后新批从当前 seq 起，
 * 旧未索引尾部永久成为区间断档。本模块在加载 idx 时：
 *  - 索引连续但落后于事件尾 ⇒ 只扫描末区间起点之后的文件尾部补齐条目；
 *  - 索引缺失/首段缺失/中间断档/超前于事件尾 ⇒ 原子重建完整 idx。
 * 派生索引：任何修复失败都不应阻断读取（调用方按 CS03 保守处理）。
 */
import { promises as fs } from 'node:fs';
import type { EventIdxEntry } from './eventLogStorageTypes';

const IDX_REPAIR_BATCH_SIZE = 256;

export interface EventLogIdxRepairHost {
  idxEntries: EventIdxEntry[];
  idxBatchStartSeq: number;
  idxBatchStartOffset: number;
  idxBatchCount: number;
}

export interface PendingIdxBatch {
  startSeq: number;
  startOffset: number;
  count: number;
}

export interface EventLogIdxRepairResult {
  entries: EventIdxEntry[];
  changed: boolean;
  mode: 'none' | 'deferred-tail' | 'full';
  pending?: PendingIdxBatch;
}

function parseEventSeq(text: string): number | null {
  if (!text.trim()) return null;
  try {
    const parsed = JSON.parse(text) as { seq?: unknown };
    return typeof parsed?.seq === 'number' ? parsed.seq : null;
  } catch {
    // @ignore-catch 坏行不进入索引（行偏移仍由字节扫描保持准确）
    return null;
  }
}

/**
 * 逐行精确字节扫描（overlap 分块），回调拿到的 lineStart 是该行首字节绝对偏移。
 * 回调返回 false 可提前停止扫描。
 */
async function scanEventLines(
  filePath: string,
  startOffset: number,
  onLine: (seq: number, lineStart: number) => boolean | void
): Promise<void> {
  const fh = await fs.open(filePath, 'r');
  try {
    const chunk = Buffer.allocUnsafe(64 * 1024);
    let offset = startOffset;
    let lineStart = startOffset;
    let carry = Buffer.alloc(0);
    let stopped = false;
    for (;;) {
      const { bytesRead } = await fh.read(chunk, 0, chunk.length, offset);
      if (bytesRead === 0) break;
      offset += bytesRead;
      const data = carry.length
        ? Buffer.concat([carry, chunk.subarray(0, bytesRead)])
        : Buffer.from(chunk.subarray(0, bytesRead));
      let start = 0;
      for (;;) {
        const nl = data.indexOf(0x0a, start);
        if (nl < 0) break;
        const lineStartAbs = lineStart;
        lineStart += nl - start + 1;
        const seq = parseEventSeq(data.subarray(start, nl).toString('utf8'));
        start = nl + 1;
        if (seq !== null && onLine(seq, lineStartAbs) === false) {
          stopped = true;
          break;
        }
      }
      if (stopped) break;
      carry = Buffer.from(data.subarray(start));
    }
    if (!stopped && carry.length > 0) {
      const seq = parseEventSeq(carry.toString('utf8'));
      if (seq !== null) onLine(seq, lineStart);
    }
  } finally {
    await fh.close();
  }
}

async function readFirstEventSeq(filePath: string): Promise<number | null> {
  let first: number | null = null;
  await scanEventLines(filePath, 0, (seq) => {
    first = seq;
    return false;
  });
  return first;
}

async function rebuildIdx(
  filePath: string,
  idxFilePath: string
): Promise<EventIdxEntry[]> {
  const entries: EventIdxEntry[] = [];
  let batchStartSeq = 0;
  let batchStartOffset = 0;
  let batchCount = 0;
  let lastSeq = 0;
  await scanEventLines(filePath, 0, (seq, lineStart) => {
    if (batchCount === 0) {
      batchStartSeq = seq;
      batchStartOffset = lineStart;
    }
    batchCount += 1;
    lastSeq = seq;
    if (batchCount >= IDX_REPAIR_BATCH_SIZE) {
      entries.push({
        fromSeq: batchStartSeq,
        toSeq: seq,
        byteOffset: batchStartOffset,
        count: batchCount,
      });
      batchCount = 0;
    }
  });
  if (batchCount > 0) {
    entries.push({
      fromSeq: batchStartSeq,
      toSeq: lastSeq,
      byteOffset: batchStartOffset,
      count: batchCount,
    });
  }
  if (entries.length === 0) {
    await fs.rm(idxFilePath, { force: true }).catch(() => {});
    return entries;
  }
  const tmpPath = `${idxFilePath}.rebuild-${process.pid}-${Date.now()}.tmp`;
  try {
    await fs.writeFile(
      tmpPath,
      entries.map((e) => JSON.stringify(e)).join('\n') + '\n',
      'utf8'
    );
    await fs.rename(tmpPath, idxFilePath);
  } catch (err) {
    await fs.rm(tmpPath, { force: true }).catch(() => {});
    throw err;
  }
  return entries;
}

async function computePendingBatch(
  filePath: string,
  last: EventIdxEntry
): Promise<PendingIdxBatch | null> {
  let startSeq = 0;
  let startOffset = 0;
  let count = 0;
  await scanEventLines(filePath, last.byteOffset, (seq, lineStart) => {
    if (seq <= last.toSeq) return;
    if (count === 0) {
      startSeq = seq;
      startOffset = lineStart;
    }
    count += 1;
  });
  return count > 0 ? { startSeq, startOffset, count } : null;
}

export async function repairEventLogIdx(params: {
  filePath: string;
  idxFilePath: string;
  entries: EventIdxEntry[];
  tailSeq: number;
}): Promise<EventLogIdxRepairResult> {
  const { filePath, idxFilePath, entries, tailSeq } = params;
  // idx 完全缺失/无有效条目 ⇒ 保持既有"续页锚点/逐行"降级语义，不在读路径重建整表。
  if (entries.length === 0) {
    return { entries, changed: false, mode: 'none' };
  }
  let firstSeq: number | null;
  try {
    firstSeq = await readFirstEventSeq(filePath);
  } catch {
    return { entries, changed: false, mode: 'none' };
  }
  if (firstSeq === null) {
    return { entries, changed: false, mode: 'none' };
  }
  const last = entries[entries.length - 1];
  const contiguous =
    entries.length > 0 &&
    entries[0].fromSeq === firstSeq &&
    entries.every(
      (entry, i) =>
        i === 0 ||
        (entry.fromSeq === entries[i - 1].toSeq + 1 &&
          entry.byteOffset >= entries[i - 1].byteOffset)
    );
  if (!contiguous || (last && last.toSeq > tailSeq)) {
    try {
      const rebuilt = await rebuildIdx(filePath, idxFilePath);
      return { entries: rebuilt, changed: true, mode: 'full' };
    } catch {
      return { entries, changed: false, mode: 'none' };
    }
  }
  if (!last || last.toSeq === tailSeq) {
    return { entries, changed: false, mode: 'none' };
  }
  try {
    const pending = await computePendingBatch(filePath, last);
    if (!pending) {
      return { entries, changed: false, mode: 'none' };
    }
    // 保留既有"部分批留在内存、续满 256 再落盘"语义：重启后把未索引尾部
    // 重新装回内存批起点，后续 append 会把它一起折叠进下一区间（不再产生断档）。
    return {
      entries,
      changed: false,
      mode: 'deferred-tail',
      pending,
    };
  } catch {
    return { entries, changed: false, mode: 'none' };
  }
}

/** 加载 idx 后的宿主适配（保证 EventLogStorage 行数不越 R04-001） */
export async function repairEventLogIdxForHost(
  host: EventLogIdxRepairHost,
  filePath: string,
  idxFilePath: string,
  tailSeq: number
): Promise<void> {
  const result = await repairEventLogIdx({
    filePath,
    idxFilePath,
    entries: host.idxEntries,
    tailSeq,
  });
  if (result.changed) host.idxEntries = result.entries;
  if (result.mode === 'full') {
    host.idxBatchStartSeq = 0;
    host.idxBatchStartOffset = 0;
    host.idxBatchCount = 0;
  } else if (result.mode === 'deferred-tail' && result.pending) {
    host.idxBatchStartSeq = result.pending.startSeq;
    host.idxBatchStartOffset = result.pending.startOffset;
    host.idxBatchCount = result.pending.count;
  }
}
