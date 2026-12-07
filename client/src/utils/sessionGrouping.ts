/**
 * 会话列表分组与来源标签的纯函数（2026-12-07）
 *
 * 从 `SessionHistorySidebar` / `SessionListItem` 中抽出，便于单测并避免展示层各写一套：
 * - 时间分组：今天 / 昨天 / 近 7 天 / 更早（按本地时区自然日）
 * - 来源标签：仅跨渠道会话（QQ/微信/CLI 等）需要展示，Web 是桌面端默认来源
 */

export type SessionTimeGroupKey = "today" | "yesterday" | "last7" | "earlier";

export interface SessionTimeGroup<T> {
  key: SessionTimeGroupKey;
  items: T[];
}

const SESSION_GROUP_DAY_MS = 24 * 60 * 60 * 1000;

/** 本地时区当天 00:00 的毫秒时间戳（跨时区/夏令时由 Date 自行处理） */
function startOfLocalDay(date: Date): number {
  return new Date(
    date.getFullYear(),
    date.getMonth(),
    date.getDate(),
  ).getTime();
}

/**
 * 解析会话所属的时间分组。
 *
 * 边界口径：今天 = [今日 00:00, ∞)；昨天 = [昨日 00:00, 今日 00:00)；
 * 近 7 天 = [7 天前 00:00, 昨日 00:00)；其余（含非法时间）归入更早。
 */
export function resolveSessionTimeGroupKey(
  updatedAt: string | undefined,
  now: Date = new Date(),
): SessionTimeGroupKey {
  const ts = updatedAt ? Date.parse(updatedAt) : NaN;
  if (!Number.isFinite(ts)) return "earlier";
  const todayStart = startOfLocalDay(now);
  if (ts >= todayStart) return "today";
  if (ts >= todayStart - SESSION_GROUP_DAY_MS) return "yesterday";
  if (ts >= todayStart - 7 * SESSION_GROUP_DAY_MS) return "last7";
  return "earlier";
}

/**
 * 按时间分组，保持入参顺序（调用方已按置顶 + `updatedAt` 倒序排好）。
 * 空分组不返回，避免列表出现无内容的组标题。
 */
export function groupSessionsByTime<T extends { updatedAt?: string }>(
  sessions: T[],
  now: Date = new Date(),
): SessionTimeGroup<T>[] {
  const buckets: Record<SessionTimeGroupKey, T[]> = {
    today: [],
    yesterday: [],
    last7: [],
    earlier: [],
  };
  for (const session of sessions) {
    buckets[resolveSessionTimeGroupKey(session.updatedAt, now)].push(session);
  }
  return (["today", "yesterday", "last7", "earlier"] as const)
    .filter((key) => buckets[key].length > 0)
    .map((key) => ({ key, items: buckets[key] }));
}

/**
 * 是否需要在会话行展示来源标签。
 *
 * 桌面端与 Web 会话占绝大多数，逐行显示 `【Web】` 只是噪音；
 * 只有跨渠道来源（QQ/微信/飞书/CLI 等）才携带区分信息。
 */
export function shouldShowSourceLabel(source?: string | null): boolean {
  if (!source) return false;
  return source.toLowerCase() !== "web";
}
