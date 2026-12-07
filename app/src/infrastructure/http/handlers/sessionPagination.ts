/**
 * 会话列表分页切片（2026-12-07 P2-4）
 *
 * 纯函数，便于单测；仅当调用方显式传 `paginated=1` 时由
 * `handleListSessions` 使用，保持既有「直接返回数组」契约不变。
 */
export interface SessionPage<T> {
  items: T[];
  total: number;
  limit: number;
  offset: number;
}

export function paginateSessions<T>(
  items: T[],
  limit: number,
  offset: number
): SessionPage<T> {
  const safeLimit =
    Number.isFinite(limit) && limit > 0
      ? Math.min(Math.floor(limit), 500)
      : 100;
  const safeOffset =
    Number.isFinite(offset) && offset > 0 ? Math.floor(offset) : 0;
  return {
    items: items.slice(safeOffset, safeOffset + safeLimit),
    total: items.length,
    limit: safeLimit,
    offset: safeOffset,
  };
}
