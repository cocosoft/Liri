/** 会话服务公共接口类型（自 sessionService.ts 拆出）。 */

// ─── B2（2026-10-30）：按轮摘要契约 ───
/**
 * 一轮的摘要（`roundIndex` 为**绝对轮号**，相对整会话历史）。
 *
 * 与 `client/src/utils/roundSummaries.ts` 的 `RoundSummary` 区别：后者只覆盖**已加载消息**，
 * `roundIndex` 是相对序号；本类型的轮号由后端按全量历史给出，用于把未加载轮次补齐到导航器。
 */
export interface SessionRoundSummary {
  roundIndex: number;
  userMsgId: string;
  userMsg: string;
  assistantMsg: string;
  timestamp: number;
}

/** 消息全文搜索命中（/v1/sessions/messages/search） */
export interface MessageSearchHit {
  id: string;
  sessionId?: string;
  messageId?: string;
  title: string;
  content: string;
  snippet: string;
  score: number;
  timestamp: number;
}

/** 消息全文搜索元信息（meta=1 时返回） */
export interface MessageSearchMeta {
  skippedShards: number;
  timedOut: boolean;
}
