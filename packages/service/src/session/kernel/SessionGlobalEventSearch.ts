import type { SessionEventLogSearchHit } from './SessionEventLogSearchIndex';

export interface GlobalSessionEventHit extends SessionEventLogSearchHit {
  sessionId: string;
  sessionTitle?: string;
}

export interface GlobalSessionEventPage {
  hits: GlobalSessionEventHit[];
  total: number;
  nextCursor?: string;
}

/** 跨会话命中合并排序：score desc → time desc → sessionId → seq asc（确定性） */
export function rankGlobalEventHits(
  hits: readonly GlobalSessionEventHit[]
): GlobalSessionEventHit[] {
  return [...hits].sort(
    (a, b) =>
      b.score - a.score ||
      b.time - a.time ||
      a.sessionId.localeCompare(b.sessionId) ||
      a.seq - b.seq ||
      a.type.localeCompare(b.type)
  );
}

function encodeOffset(offset: number): string {
  return Buffer.from(JSON.stringify({ o: offset }), 'utf8').toString('base64url');
}

function decodeOffset(cursor: string | undefined): number {
  if (!cursor) return 0;
  try {
    const parsed = JSON.parse(
      Buffer.from(cursor, 'base64url').toString('utf8')
    ) as { o?: unknown };
    return typeof parsed.o === 'number' &&
      Number.isInteger(parsed.o) &&
      parsed.o >= 0
      ? parsed.o
      : 0;
  } catch {
    // @ignore-catch — 非法 cursor 按从开头分页处理
    return 0;
  }
}

export function paginateGlobalEventHits(
  rankedHits: readonly GlobalSessionEventHit[],
  limit = 20,
  cursor?: string
): GlobalSessionEventPage {
  const safeLimit = Math.max(1, Math.min(limit, 100));
  const offset = Math.min(decodeOffset(cursor), rankedHits.length);
  const hits = rankedHits.slice(offset, offset + safeLimit);
  const end = offset + hits.length;
  return {
    hits: [...hits],
    total: rankedHits.length,
    ...(end < rankedHits.length ? { nextCursor: encodeOffset(end) } : {}),
  };
}
