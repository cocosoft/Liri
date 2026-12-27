/**
 * 会话列表筛选 / 分组偏好的持久化（2026-12-07 收尾优化）
 *
 * 侧栏的筛选 chip 与分组视图此前每次刷新都回到默认值；这里按既有
 * `useSidebarCollapse` 的口径做「读偏好 → 校验 → 缺省回默认」，非法存量值不会破坏渲染。
 */

export const SESSION_FILTER_KEY = "liri-session-filter-v1";
export const SESSION_GROUP_MODE_KEY = "liri-session-group-mode-v1";
export const SESSION_SECTION_FILTER_KEY = "liri-session-section-filter-v1";

/** 筛选 chip 的合法取值（键名避开状态机词汇表，见 lint:state-ratchet） */
export const SESSION_FILTERS = [
  "all",
  "pinned",
  "live",
  "approval",
  "abnormal",
  "archived",
  "sidechat",
] as const;

export type SessionFilter = (typeof SESSION_FILTERS)[number];
export type SessionGroupMode = "time" | "project" | "section";

function isSessionFilter(value: unknown): value is SessionFilter {
  return (
    typeof value === "string" &&
    (SESSION_FILTERS as readonly string[]).includes(value)
  );
}

export function readSessionFilter(
  storage: Pick<Storage, "getItem">,
  key: string = SESSION_FILTER_KEY,
): SessionFilter {
  const raw = storage.getItem(key);
  return isSessionFilter(raw) ? raw : "all";
}

export function writeSessionFilter(
  storage: Pick<Storage, "setItem">,
  value: SessionFilter,
  key: string = SESSION_FILTER_KEY,
): void {
  storage.setItem(key, value);
}

export function readSessionGroupMode(
  storage: Pick<Storage, "getItem">,
  key: string = SESSION_GROUP_MODE_KEY,
): SessionGroupMode {
  const raw = storage.getItem(key);
  if (raw === "project" || raw === "section") return raw;
  return "time";
}

export function writeSessionGroupMode(
  storage: Pick<Storage, "setItem">,
  value: SessionGroupMode,
  key: string = SESSION_GROUP_MODE_KEY,
): void {
  storage.setItem(key, value);
}

/** 2026-12-25：分区筛选偏好（"all" 或具体分区名，最长 40） */
export function readSessionSectionFilter(
  storage: Pick<Storage, "getItem">,
  key: string = SESSION_SECTION_FILTER_KEY,
): string {
  const raw = storage.getItem(key);
  if (typeof raw !== "string") return "all";
  const trimmed = raw.trim();
  if (trimmed.length === 0 || trimmed.length > 40) return "all";
  return trimmed;
}

export function writeSessionSectionFilter(
  storage: Pick<Storage, "setItem">,
  value: string,
  key: string = SESSION_SECTION_FILTER_KEY,
): void {
  storage.setItem(key, value.trim() || "all");
}
