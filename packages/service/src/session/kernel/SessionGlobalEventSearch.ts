import { createHash } from 'node:crypto';
import type { SessionEventLogSearchHit } from './SessionEventLogSearchIndex';
import { resolveSessionModuleType } from '../types/sessionModuleType';

export interface GlobalSessionEventHit extends SessionEventLogSearchHit {
  sessionId: string;
  sessionTitle?: string;
}

export interface GlobalSessionEventPage {
  hits: GlobalSessionEventHit[];
  total: number;
  nextCursor?: string;
  /** cursor 绑定的语料 revision 与当前不一致，已重置到首页 */
  staleCursor?: boolean;
  /** 当前语料 revision（会话身份签名集合哈希） */
  revision?: string;
}

/** 2026-12-25：跨会话搜索语料 revision（会话身份签名集合的确定性哈希） */
export function computeGlobalSearchFingerprint(
  identities: readonly string[]
): string {
  return createHash('sha256')
    .update([...identities].sort().join('\n'))
    .digest('hex')
    .slice(0, 24);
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
      // issue #2128：统一推导 legacy 项目会话为 project，不再误按 chat 排除
      const moduleType = resolveSessionModuleType(session.metadata ?? {});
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

function encodeCursor(offset: number, fingerprint?: string): string {
  return Buffer.from(
    JSON.stringify({ o: offset, ...(fingerprint ? { r: fingerprint } : {}) }),
    'utf8'
  ).toString('base64url');
}

function decodeCursor(cursor: string | undefined): {
  offset: number;
  fingerprint?: string;
} {
  if (!cursor) return { offset: 0 };
  try {
    const parsed = JSON.parse(
      Buffer.from(cursor, 'base64url').toString('utf8')
    ) as { o?: unknown; r?: unknown };
    const offset =
      typeof parsed.o === 'number' &&
      Number.isInteger(parsed.o) &&
      parsed.o >= 0
        ? parsed.o
        : 0;
    return {
      offset,
      ...(typeof parsed.r === 'string' && parsed.r.length > 0
        ? { fingerprint: parsed.r }
        : {}),
    };
  } catch {
    // @ignore-catch — 非法 cursor 按从开头分页处理
    return { offset: 0 };
  }
}

export function paginateGlobalEventHits(
  rankedHits: readonly GlobalSessionEventHit[],
  limit = 20,
  cursor?: string,
  fingerprint?: string
): GlobalSessionEventPage {
  const safeLimit = Math.max(1, Math.min(limit, 100));
  const decoded = decodeCursor(cursor);
  const staleCursor = Boolean(
    cursor &&
    fingerprint &&
    decoded.fingerprint &&
    decoded.fingerprint !== fingerprint
  );
  const offset = staleCursor ? 0 : Math.min(decoded.offset, rankedHits.length);
  const hits = rankedHits.slice(offset, offset + safeLimit);
  const end = offset + hits.length;
  return {
    hits: [...hits],
    total: rankedHits.length,
    ...(fingerprint ? { revision: fingerprint } : {}),
    ...(staleCursor ? { staleCursor: true } : {}),
    ...(end < rankedHits.length
      ? { nextCursor: encodeCursor(end, fingerprint) }
      : {}),
  };
}
