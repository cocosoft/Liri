/**
 * 读取全部匹配事件（分页绕开 EventLogStorage.read() 默认 limit=1000 的截断）。
 *
 * 需要"完整回放/完整对账"的调用方必须用本函数，而不是裸 `read()`：
 * 裸 `read()` 默认只返回最早 1000 条，长会话会得到不完整的历史状态。
 */
import type { LiriEvent } from '../types/events';
import type { EventLogQuery } from './EventLogStorage';

export interface PagedEventLogReader {
  read(query?: EventLogQuery): Promise<LiriEvent[]>;
}

export async function readAllEventLog(
  log: PagedEventLogReader,
  query?: EventLogQuery
): Promise<LiriEvent[]> {
  const all: LiriEvent[] = [];
  let fromSeq = query?.fromSeq ?? 1;
  const toSeq = query?.toSeq ?? Number.MAX_SAFE_INTEGER;
  const pageLimit = 10_000;
  for (;;) {
    const page = await log.read({ ...query, fromSeq, limit: pageLimit });
    if (page.length === 0) break;
    all.push(...page);
    const last = page[page.length - 1];
    if (last.seq >= toSeq) break;
    if (page.length < pageLimit) break;
    const nextFrom = last.seq + 1;
    if (nextFrom <= fromSeq) break;
    fromSeq = nextFrom;
  }
  return all;
}
