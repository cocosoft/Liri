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

/** 2026-12-27（Issue #67）：标签条持久化 key 与上限（刷新后恢复，对齐 DSH 已保存 tab） */
export const SESSION_TABS_STORAGE_KEY = "liri.session-tabs.v1";
export const MAX_PERSISTED_SESSION_TABS = 20;

export function parsePersistedSessionTabs(raw: string | null): SessionTab[] {
  if (!raw) return [];
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    // @ignore-catch — 损坏的 localStorage 数据按无标签回退
    return [];
  }
  if (!Array.isArray(parsed)) return [];
  const result: SessionTab[] = [];
  const seen = new Set<string>();
  for (const item of parsed) {
    if (!item || typeof item !== "object") continue;
    const record = item as Record<string, unknown>;
    const sessionId = record["sessionId"];
    const kind = record["kind"];
    if (
      typeof sessionId !== "string" ||
      sessionId.trim() === "" ||
      (kind !== "main" && kind !== "sidechat") ||
      seen.has(sessionId)
    ) {
      continue;
    }
    seen.add(sessionId);
    const title =
      typeof record["title"] === "string" && record["title"].trim() !== ""
        ? record["title"]
        : sessionId;
    const parentSessionId =
      typeof record["parentSessionId"] === "string" &&
      record["parentSessionId"].trim() !== ""
        ? record["parentSessionId"]
        : undefined;
    result.push({
      sessionId,
      title,
      kind,
      ...(parentSessionId ? { parentSessionId } : {}),
    });
  }
  // 2026-12-28 Issue #1724：超限保留最新标签，避免新加入标签刷新后丢失
  return result.slice(-MAX_PERSISTED_SESSION_TABS);
}

export function serializeSessionTabs(tabs: readonly SessionTab[]): string {
  return JSON.stringify(tabs.slice(-MAX_PERSISTED_SESSION_TABS));
}

function capSessionTabs(
  tabs: readonly SessionTab[],
  protectedIds: readonly string[]
): SessionTab[] {
  if (tabs.length <= MAX_PERSISTED_SESSION_TABS) return [...tabs];
  const protectedSet = new Set(protectedIds);
  const protectedTabs = tabs.filter((tab) =>
    protectedSet.has(tab.sessionId)
  );
  const others = tabs.filter((tab) => !protectedSet.has(tab.sessionId));
  const room = Math.max(
    0,
    MAX_PERSISTED_SESSION_TABS - protectedTabs.length
  );
  const keptOthers = others.slice(Math.max(0, others.length - room));
  const kept = new Set(
    [...protectedTabs, ...keptOthers].map((tab) => tab.sessionId)
  );
  return tabs.filter((tab) => kept.has(tab.sessionId));
}

export function upsertSessionTab(
  tabs: readonly SessionTab[],
  tab: SessionTab
): SessionTab[] {
  const index = tabs.findIndex((item) => item.sessionId === tab.sessionId);
  if (index < 0) {
    return capSessionTabs([...tabs, tab], [
      tab.sessionId,
      ...(tab.parentSessionId ? [tab.parentSessionId] : []),
    ]);
  }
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
  // 2026-12-27 Issue #1211：父标签可被提前关闭；若关闭的是最后一个 sidechat 标签，
  // 仍需回到父会话，避免当前会话停留在已归档/无标签的 sidechat 上。
  const fallbackParentId =
    !next && closing.kind === "sidechat" ? closing.parentSessionId : undefined;
  const nextActiveSessionId = next?.sessionId ?? fallbackParentId;
  return {
    tabs: remaining,
    ...(nextActiveSessionId ? { nextActiveSessionId } : {}),
  };
}
