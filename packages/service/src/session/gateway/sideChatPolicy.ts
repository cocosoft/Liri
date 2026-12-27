/**
 * sidechat 生命周期策略（2026-12-27 Phase 38，对标 DSH client-ui-sidechat）
 *
 * - 禁止 sidechat 作为来源再次创建 sidechat（拒绝嵌套）；
 * - 默认标题按父会话下未归档 sidechat 数量递增：`侧边对话` / `侧边对话 (1)` / …。
 */

export function canUseSessionAsSideChatSource(
  source: { metadata?: unknown } | null | undefined
): boolean {
  if (!source) return false;
  const metadata = source.metadata as Record<string, unknown> | undefined;
  return metadata?.['sideChat'] !== true;
}

export interface SideChatTitleCandidate {
  title?: string;
  metadata?: unknown;
}

export function nextSideChatTitle(params: {
  sourceId: string;
  sessions: ReadonlyArray<SideChatTitleCandidate>;
  titlePrefix?: string;
}): string {
  const prefix =
    typeof params.titlePrefix === "string" && params.titlePrefix.trim() !== ""
      ? params.titlePrefix.trim()
      : "侧边对话";
  const count = params.sessions.filter((session) => {
    const meta = session.metadata as Record<string, unknown> | undefined;
    if (!meta) return false;
    return (
      meta['parentSessionId'] === params.sourceId &&
      meta['sideChat'] === true &&
      !meta['archivedAt']
    );
  }).length;
  return count === 0 ? prefix : `${prefix} (${count})`;
}
