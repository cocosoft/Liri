import type { LiriEvent } from '../types/events';

/**
 * 2026-12-25（对标 DSH SessionEventTrace / Codex rollout 审计）：
 * 事件关系纯派生视图——从既有 sourceEventSeqs 与 context/compaction.compactedRange
 * 计算正向/反向引用、压缩覆盖与替换链；不写事件、不建第二事实源。
 */
export interface SessionEventTrace {
  seq: number;
  type: string;
  sourceEventSeqs: number[];
  derivedEventSeqs: number[];
  shadowedBy: number[];
  replacedEventSeqs: number[];
  replacedBy?: number;
  replacementChain: number[];
}

interface CompactedRange {
  startSeq: number;
  endSeq: number;
}

function extractCompactedRange(event: LiriEvent): CompactedRange | null {
  if (event.type !== 'context/compaction') return null;
  const raw = (event.data as { compactedRange?: unknown } | undefined)
    ?.compactedRange as Partial<CompactedRange> | undefined;
  if (
    !raw ||
    typeof raw.startSeq !== 'number' ||
    typeof raw.endSeq !== 'number' ||
    !Number.isInteger(raw.startSeq) ||
    !Number.isInteger(raw.endSeq) ||
    raw.startSeq <= 0 ||
    raw.endSeq < raw.startSeq
  ) {
    return null;
  }
  return { startSeq: raw.startSeq, endSeq: raw.endSeq };
}

function normalizeSeqList(value: unknown): number[] {
  if (!Array.isArray(value)) return [];
  const out: number[] = [];
  const seen = new Set<number>();
  for (const item of value) {
    if (
      typeof item === 'number' &&
      Number.isInteger(item) &&
      item > 0 &&
      !seen.has(item)
    ) {
      seen.add(item);
      out.push(item);
    }
  }
  return out;
}

function shadowedByOf(events: readonly LiriEvent[], seq: number): number[] {
  const result: number[] = [];
  for (const event of events) {
    if (event.seq === seq) continue;
    const range = extractCompactedRange(event);
    if (range && seq >= range.startSeq && seq <= range.endSeq) {
      result.push(event.seq);
    }
  }
  return result.sort((a, b) => a - b);
}

function derivedFromOf(events: readonly LiriEvent[], seq: number): number[] {
  const result: number[] = [];
  for (const event of events) {
    if (event.seq === seq) continue;
    const refs = normalizeSeqList(event.sourceEventSeqs);
    if (refs.includes(seq)) result.push(event.seq);
  }
  return result.sort((a, b) => a - b);
}

function replacedByOf(
  events: readonly LiriEvent[],
  seq: number
): number | undefined {
  const shadowed = shadowedByOf(events, seq);
  if (shadowed.length > 0) return shadowed[0];
  const derived = derivedFromOf(events, seq);
  return derived[0];
}

export function buildSessionEventTrace(
  events: readonly LiriEvent[],
  seq: number
): SessionEventTrace | null {
  if (!Number.isInteger(seq) || seq <= 0) return null;
  const target = events.find((event) => event.seq === seq);
  if (!target) return null;

  const sourceEventSeqs = normalizeSeqList(target.sourceEventSeqs);
  const derivedEventSeqs = derivedFromOf(events, seq);
  const shadowedBy = shadowedByOf(events, seq);
  const replacedBy = replacedByOf(events, seq);
  const range = extractCompactedRange(target);
  const replacedEventSeqs = range
    ? events
        .filter(
          (event) => event.seq >= range.startSeq && event.seq <= range.endSeq
        )
        .map((event) => event.seq)
        .sort((a, b) => a - b)
    : [];

  const replacementChain: number[] = [];
  const visited = new Set<number>([seq]);
  let cursor = replacedBy;
  while (
    cursor !== undefined &&
    !visited.has(cursor) &&
    replacementChain.length < 32
  ) {
    visited.add(cursor);
    replacementChain.push(cursor);
    cursor = replacedByOf(events, cursor);
  }

  return {
    seq,
    type: target.type,
    sourceEventSeqs,
    derivedEventSeqs,
    shadowedBy,
    replacedEventSeqs,
    ...(replacedBy !== undefined ? { replacedBy } : {}),
    replacementChain,
  };
}
