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

export interface GlobalSearchSessionLike {
  id: string;
  title?: string;
  archivedAt?: unknown;
  metadata?: Record<string, unknown> | null;
}

/** 归档判定与列表接口同口径：顶层 archivedAt 或 metadata.archivedAt 非空字符串 */
export function isArchivedGlobalSearchSession(
  session: GlobalSearchSessionLike
): boolean {
  const metadata = session.metadata ?? {};
  const archived =
    typeof session.archivedAt === 'string'
      ? session.archivedAt
      : metadata.archivedAt;
  return typeof archived === 'string' && archived.length > 0;
}

/** 2026-12-25：跨会话搜索候选过滤（默认排除归档；可按 moduleType 收口） */
export function filterGlobalSearchSessions<T extends GlobalSearchSessionLike>(
  sessions: readonly T[],
  options: { includeArchived?: boolean; moduleType?: string }
): { sessions: T[]; archivedFiltered: number; moduleFiltered: number } {
  let archivedFiltered = 0;
  let moduleFiltered = 0;
  const result: T[] = [];
  for (const session of sessions) {
    if (!options.includeArchived && isArchivedGlobalSearchSession(session)) {
      archivedFiltered += 1;
      continue;
    }
    if (options.moduleType) {
      const metadata = session.metadata ?? {};
      const moduleType =
        typeof metadata.moduleType === 'string'
          ? metadata.moduleType
          : 'chat';
      if (moduleType !== options.moduleType) {
        moduleFiltered += 1;
        continue;
      }
    }
    result.push(session);
  }
  return { sessions: result, archivedFiltered, moduleFiltered };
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
