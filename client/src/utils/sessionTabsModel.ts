/**
 * 会话标签模型（2026-12-27 Phase 38，Issue #55）
 *
 * 为 sidechat 提供独立标签条：父会话标签 + sidechat 标签，纯函数便于单测。
 */
export type SessionTabKind = "main" | "sidechat";

export interface SessionTab {
  sessionId: string;
  title: string;
  kind: SessionTabKind;
  parentSessionId?: string;
}

export function upsertSessionTab(
  tabs: readonly SessionTab[],
  tab: SessionTab
): SessionTab[] {
  const index = tabs.findIndex((item) => item.sessionId === tab.sessionId);
  if (index < 0) return [...tabs, tab];
  const existing = tabs[index]!;
  if (
    existing.title === tab.title &&
    existing.kind === tab.kind &&
    existing.parentSessionId === tab.parentSessionId
  ) {
    return tabs as SessionTab[];
  }
  return tabs.map((item, i) => (i === index ? tab : item));
}

export function ensureSideChatTabs(
  tabs: readonly SessionTab[],
  input: {
    child: { id: string; title: string; parentSessionId?: string };
    parent?: { id: string; title: string };
  }
): SessionTab[] {
  let next: SessionTab[] = [...tabs];
  if (input.child.parentSessionId && input.parent) {
    next = upsertSessionTab(next, {
      sessionId: input.parent.id,
      title: input.parent.title || input.parent.id,
      kind: "main",
    });
  }
  next = upsertSessionTab(next, {
    sessionId: input.child.id,
    title: input.child.title || input.child.id,
    kind: "sidechat",
    ...(input.child.parentSessionId
      ? { parentSessionId: input.child.parentSessionId }
      : {}),
  });
  return next;
}

export function closeSessionTab(
  tabs: readonly SessionTab[],
  sessionId: string,
  activeSessionId: string | undefined
): { tabs: SessionTab[]; nextActiveSessionId?: string } {
  const index = tabs.findIndex((item) => item.sessionId === sessionId);
  if (index < 0) return { tabs: [...tabs] };
  const closing = tabs[index]!;
  const remaining = tabs.filter((item) => item.sessionId !== sessionId);
  if (activeSessionId !== sessionId) return { tabs: remaining };

  const parentTab = closing.parentSessionId
    ? remaining.find((item) => item.sessionId === closing.parentSessionId)
    : undefined;
  const next =
    parentTab ??
    remaining[Math.min(index, remaining.length - 1)] ??
    remaining[0];
  return {
    tabs: remaining,
    ...(next ? { nextActiveSessionId: next.sessionId } : {}),
  };
}
