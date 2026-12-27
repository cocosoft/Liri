/**
 * sidechat 生命周期策略（2026-12-27 Phase 38，对标 DSH client-ui-sidechat）
 *
 * - 禁止 sidechat 作为来源再次创建 sidechat（拒绝嵌套）；
 * - 默认标题按父会话下未归档 sidechat 数量递增：`侧边对话` / `侧边对话 (1)` / …；
 * - fork 时取消继承自父会话的 queued 输入（避免侧会话首轮消费父输入）。
 */
import type { LiriEvent } from "../types/events";
import {
  deriveSessionInputQueue,
  SESSION_INPUT_STATUS,
} from "../kernel/SessionInputQueue";

export interface SideChatQueueCleanupEvent {
  type: "context/steering";
  data: Record<string, unknown>;
}

/** 2026-12-27 Issue #63：为 sidechat 子会话生成“取消继承 queued 输入”事件 */
export function buildSideChatQueueCleanupEvents(
  prefixEvents: readonly LiriEvent[]
): SideChatQueueCleanupEvent[] {
  const queued = deriveSessionInputQueue(prefixEvents).filter(
    (item) => item.status === SESSION_INPUT_STATUS.queued
  );
  return queued.map((item) => ({
    type: "context/steering",
    data: {
      text: item.text,
      message: item.text,
      source: item.source,
      inputId: item.inputId,
      status: SESSION_INPUT_STATUS.canceled,
      createdAt: item.createdAt,
      ...(item.idempotencyKey
        ? { idempotencyKey: item.idempotencyKey }
        : {}),
      ...(item.order !== undefined ? { order: item.order } : {}),
    },
  }));
}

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
