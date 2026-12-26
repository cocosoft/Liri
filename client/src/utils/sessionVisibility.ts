/** 2026-12-26（DSH sidechat）：主侧栏默认隐藏 sideChat 侧会话 */
export function isMainSidebarSession(session: {
  sideChat?: boolean;
}): boolean {
  return session.sideChat !== true;
}

/**
 * 2026-12-26（Phase 10）：按侧栏筛选 tab 判断会话可见性。
 * - `sidechat` 专用 tab：只展示 sideChat 会话（独立入口，不混入主列表）；
 * - 其余 tab：保持主侧栏隐藏 sideChat 的既有语义。
 */
export function isSessionVisibleInFilter(
  session: { sideChat?: boolean },
  filterTab: string,
): boolean {
  if (filterTab === "sidechat") return session.sideChat === true;
  return isMainSidebarSession(session);
}
