/**
 * 2026-12-27 Issue #?：legacy 事件读取分页（limit>10000 时避免 EventLogStorage.read 静默截断）。
 */
import type { LiriEvent } from '../types/events';

export interface EventReadQuery {
  fromSeq?: number;
  toSeq?: number;
  types?: LiriEvent['type'][];
  limit?: number;
}

export async function readEventsPaged(
  read: (query?: EventReadQuery) => Promise<LiriEvent[]>,
  query?: EventReadQuery,
  pageSize: number = 10000
): Promise<LiriEvent[]> {
  const requested = query?.limit ?? 1000;
  const effectivePage =
    Number.isInteger(pageSize) && pageSize > 0 ? pageSize : 10000;
  if (requested <= effectivePage) return read(query);

  const events: LiriEvent[] = [];
  let cursor = query?.fromSeq ?? 1;
  const end = query?.toSeq ?? Number.MAX_SAFE_INTEGER;
  while (events.length < requested) {
    const limit = Math.min(effectivePage, requested - events.length);
    const batch = await read({
      ...(query ?? {}),
      fromSeq: cursor,
      limit,
    });
    if (batch.length === 0) break;
    events.push(...batch);
    const lastSeq = batch[batch.length - 1]!.seq;
    if (batch.length < limit || lastSeq >= end) break;
    const next = lastSeq + 1;
    if (next <= cursor) break;
    cursor = next;
  }
  return events;
}
