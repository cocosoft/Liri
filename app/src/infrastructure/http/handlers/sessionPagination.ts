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

import { createHash } from 'node:crypto';

/** lite 会话列表内容 ETag（SHA-256 前 16 hex，弱校验资源表示） */
export function buildSessionListEtag(body: string): string {
  return `"${createHash('sha256').update(body, 'utf-8').digest('hex').slice(0, 16)}"`;
}

/** 判断 If-None-Match 是否命中当前 ETag（支持逗号列表与弱 ETag 比较） */
export function isSessionListNotModified(
  ifNoneMatch: string | string[] | undefined,
  etag: string
): boolean {
  if (!ifNoneMatch) return false;
  const raw = Array.isArray(ifNoneMatch)
    ? ifNoneMatch.join(',')
    : ifNoneMatch;
  const stripWeak = (v: string) => v.trim().replace(/^W\//, '');
  const target = stripWeak(etag);
  return raw.split(',').some((candidate) => {
    const value = stripWeak(candidate);
    return value === '*' || value === target;
  });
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
