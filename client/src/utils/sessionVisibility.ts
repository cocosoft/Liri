/** 2026-12-26（DSH sidechat）：主侧栏默认隐藏 sideChat 侧会话 */
export function isMainSidebarSession(session: {
  sideChat?: boolean;
}): boolean {
  return session.sideChat !== true;
}
