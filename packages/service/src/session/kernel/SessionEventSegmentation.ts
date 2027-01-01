/**
 * Phase C：按 turn/compaction 事件分段 + 事件前缀二分定位首个分歧段。
 *
 * 所有操作只读、纯函数；调用方注入 deriveDigest（通常为 deriveSessionSurface + canonical digest），
 * 仅在首个分歧段上保留完整 diff 报告，不 dump 全量会话。
 */
import {
  diffCanonicalSessionDigests,
  type CanonicalSessionDigest,
  type SessionCanonicalDiffReport,
} from './SessionCanonicalDigest';

export interface SegmentableEvent {
  type: string;
  seq: number;
  data?: Record<string, unknown>;
}

export interface SessionEventSegment {
  index: number;
  kind: 'turn' | 'compaction' | 'fork' | 'prefix';
  turn?: number;
  fromSeq: number;
  toSeq: number;
  startIndex: number;
  endIndex: number;
  eventCount: number;
}

export function segmentSessionEvents(
  events: readonly SegmentableEvent[],
  options: { forkBoundarySeqs?: readonly number[] } = {}
): SessionEventSegment[] {
  const segments: SessionEventSegment[] = [];
  const forkBoundaries = new Set(options.forkBoundarySeqs ?? []);
  let i = 0;
  while (i < events.length) {
    const ev = events[i]!;
    if (forkBoundaries.has(ev.seq)) {
      // fork 边界：到下一个 turn/compaction 前为 fork 段
      const start = i;
      while (
        i < events.length &&
        events[i]!.type !== 'turn/start' &&
        events[i]!.type !== 'context/compaction' &&
        !(i > start && forkBoundaries.has(events[i]!.seq))
      ) {
        i += 1;
      }
      segments.push({
        index: segments.length,
        kind: 'fork',
        fromSeq: events[start]!.seq,
        toSeq: events[i - 1]!.seq,
        startIndex: start,
        endIndex: i - 1,
        eventCount: i - start,
      });
      continue;
    }
    if (ev.type === 'turn/start') {
      const start = i;
      const turn =
        typeof ev.data?.turn === 'number' ? ev.data.turn : undefined;
      let j = i;
      while (j < events.length) {
        if (events[j]!.type === 'turn/end') {
          j += 1;
          break;
        }
        j += 1;
      }
      segments.push({
        index: segments.length,
        kind: 'turn',
        ...(turn !== undefined ? { turn } : {}),
        fromSeq: events[start]!.seq,
        toSeq: events[j - 1]!.seq,
        startIndex: start,
        endIndex: j - 1,
        eventCount: j - start,
      });
      i = j;
      continue;
    }
    if (ev.type === 'context/compaction') {
      segments.push({
        index: segments.length,
        kind: 'compaction',
        fromSeq: ev.seq,
        toSeq: ev.seq,
        startIndex: i,
        endIndex: i,
        eventCount: 1,
      });
      i += 1;
      continue;
    }
    const start = i;
    while (
      i < events.length &&
      events[i]!.type !== 'turn/start' &&
      events[i]!.type !== 'context/compaction'
    ) {
      i += 1;
    }
    segments.push({
      index: segments.length,
      kind: 'prefix',
      fromSeq: events[start]!.seq,
      toSeq: events[i - 1]!.seq,
      startIndex: start,
      endIndex: i - 1,
      eventCount: i - start,
    });
  }
  return segments;
}

export interface SessionEventSegmentSummary {
  index: number;
  kind: SessionEventSegment['kind'];
  turn?: number;
  fromSeq: number;
  toSeq: number;
  eventCount: number;
  digest?: string;
  equalTo?: boolean;
  divergence?: SessionCanonicalDiffReport['firstDivergence'];
}

/** 每段紧凑摘要（摘要先行；可选注入 deriveDigest 输出段前缀 digest）。 */
export function summarizeSessionEventSegments(
  events: readonly SegmentableEvent[],
  options?: {
    deriveDigest?: (prefixEvents: readonly SegmentableEvent[]) => CanonicalSessionDigest;
    reference?: CanonicalSessionDigest;
  }
): SessionEventSegmentSummary[] {
  return segmentSessionEvents(events).map((seg) => {
    const summary: SessionEventSegmentSummary = {
      index: seg.index,
      kind: seg.kind,
      ...(seg.turn !== undefined ? { turn: seg.turn } : {}),
      fromSeq: seg.fromSeq,
      toSeq: seg.toSeq,
      eventCount: seg.eventCount,
    };
    if (options?.deriveDigest) {
      const digest = options.deriveDigest(events.slice(0, seg.endIndex + 1));
      summary.digest = digest.digest;
      if (options.reference) {
        const report = diffCanonicalSessionDigests(options.reference, digest);
        summary.equalTo = report.equal;
        if (report.firstDivergence) summary.divergence = report.firstDivergence;
      }
    }
    return summary;
  });
}

export interface EventPrefixBisectionResult {
  firstDivergentSegmentIndex?: number;
  leftSegment?: SessionEventSegment;
  rightSegment?: SessionEventSegment;
  comparisons: number;
  report?: SessionCanonicalDiffReport;
}

/**
 * 按段二分：比较 left/right 前 k 段的 canonical digest，定位首个分歧段。
 * 前缀相等具有单调性（一旦分歧后续前缀仍不等），因此 O(log 段数) 次 derive。
 */
export function bisectFirstDivergentEventSegment(input: {
  leftEvents: readonly SegmentableEvent[];
  rightEvents: readonly SegmentableEvent[];
  deriveDigest: (
    events: readonly SegmentableEvent[]
  ) => CanonicalSessionDigest;
}): EventPrefixBisectionResult {
  const leftSegments = segmentSessionEvents(input.leftEvents);
  const rightSegments = segmentSessionEvents(input.rightEvents);
  const n = Math.min(leftSegments.length, rightSegments.length);
  const digestPrefix = (
    events: readonly SegmentableEvent[],
    segments: readonly SessionEventSegment[],
    count: number
  ): CanonicalSessionDigest => {
    if (count <= 0) return input.deriveDigest([]);
    const endIndex = segments[count - 1]!.endIndex;
    return input.deriveDigest(events.slice(0, endIndex + 1));
  };
  const fullLeft = input.deriveDigest(input.leftEvents);
  const fullRight = input.deriveDigest(input.rightEvents);
  const fullReport = diffCanonicalSessionDigests(fullLeft, fullRight);
  if (fullReport.equal) {
    return { comparisons: 0 };
  }
  if (n === 0) {
    return { comparisons: 0, report: fullReport };
  }
  let comparisons = 0;
  let lo = 1;
  let hi = n;
  while (lo < hi) {
    const mid = (lo + hi) >> 1;
    comparisons += 1;
    const l = digestPrefix(input.leftEvents, leftSegments, mid);
    const r = digestPrefix(input.rightEvents, rightSegments, mid);
    if (diffCanonicalSessionDigests(l, r).equal) lo = mid + 1;
    else hi = mid;
  }
  // lo 可能为 n 且第 n 段前缀仍相等（仅右/左侧尾部多出额外段）⇒ 取 min 段数后的下一个边界
  const l = digestPrefix(input.leftEvents, leftSegments, lo);
  const r = digestPrefix(input.rightEvents, rightSegments, lo);
  const report = diffCanonicalSessionDigests(l, r);
  const divergesAtLo = !report.equal;
  const index = divergesAtLo
    ? lo - 1
    : Math.min(leftSegments.length, rightSegments.length);
  return {
    firstDivergentSegmentIndex: index,
    ...(leftSegments[index] ? { leftSegment: leftSegments[index] } : {}),
    ...(rightSegments[index] ? { rightSegment: rightSegments[index] } : {}),
    comparisons,
    report,
  };
}
