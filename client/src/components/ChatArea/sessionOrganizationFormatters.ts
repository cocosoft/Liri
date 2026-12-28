/**
 * SessionOrganizationPanel 纯格式化/类型辅助（P2 合并门禁：控行拆分）。
 */

export type SideChatActivityStatus = "running" | "attention" | "done";

export function sideChatActivityStatus(status?: string): SideChatActivityStatus {
  if (status === "running") return "running";
  if (status === "requires_action") return "attention";
  return "done";
}

export function sideChatUpdatedAt(value?: string | number): number {
  if (typeof value === "number") return Number.isFinite(value) ? value : 0;
  if (typeof value === "string") {
    const parsed = Date.parse(value);
    return Number.isNaN(parsed) ? 0 : parsed;
  }
  return 0;
}

export interface SessionStatsSummary {
  turns: number;
  steps: number;
  llmRequests: number;
  toolCalls: number;
  toolErrorCount: number;
  llmErrorCount: number;
  llmAbortedCount: number;
  llmWallMs: number;
  toolWallMs: number;
  firstTokenMs?: number;
  totalTokens: number;
  promptTokens: number;
  completionTokens: number;
  cacheReadTokens: number;
  cacheCreationTokens: number;
  compactionCount: number;
  eventCount: number;
  lastSeq: number;
  modelBreakdown?: Record<
    string,
    {
      llmRequests: number;
      llmWallMs: number;
      promptTokens: number;
      completionTokens: number;
      cacheReadTokens: number;
      cacheCreationTokens: number;
      totalTokens: number;
      llmErrorCount: number;
      llmAbortedCount: number;
    }
  >;
}

export interface EventHit {
  seq: number;
  type: string;
  messageId?: string;
  snippet: string;
  score: number;
}

export interface SessionAttachmentItem {
  type: string;
  identityKey: string;
  payload: Record<string, unknown>;
  createdAt: number;
  updatedAt: number;
}

export interface SessionObservationPayload {
  observation?: {
    sessionId?: string;
    generation?: number;
    lastSeq?: number;
    eventCount?: number;
    eventRevision?: string;
    summary?: Record<string, unknown>;
    surface?: Record<string, unknown>;
  };
  liveTurnSnapshot?: unknown;
}

export interface SessionProjectionMeta {
  key: string;
  stateVersion?: number;
}

export interface SessionProjectionDetail {
  key: string;
  stateVersion?: number;
  eventRevision?: string;
  value: unknown;
}

export interface SessionTimelineResult {
  sessionId: string;
  untilSeq: number | null;
  tailSeq: number;
  eventCount: number;
  isHistoricalSlice: boolean;
  messages: Array<{
    id?: string;
    role?: string;
    content?: unknown;
  }>;
}

export function summarizeTimelineMessage(message: {
  role?: string;
  content?: unknown;
}): string {
  if (typeof message.content === "string") return message.content.slice(0, 160);
  try {
    return JSON.stringify(message.content ?? "").slice(0, 160);
  } catch {
    // @ignore-catch — 仅用于历史时点消息摘要降级展示
    return "";
  }
}

export interface SessionMemoryItem {
  id?: string;
  type?: string;
  category?: string;
  content?: string;
  text?: string;
  summary?: string;
  memory?: string;
  createdAt?: number;
  timestamp?: number;
  [key: string]: unknown;
}

export function summarizeMemoryItem(item: SessionMemoryItem): string {
  for (const key of ["content", "text", "summary", "memory"] as const) {
    const value = item[key];
    if (typeof value === "string" && value.trim()) return value;
  }
  try {
    return JSON.stringify(item).slice(0, 200);
  } catch {
    // @ignore-catch — 仅用于记忆摘要降级展示
    return "";
  }
}

export function summarizeAttachmentPayload(payload: Record<string, unknown>): string {
  for (const key of ["path", "filePath", "url", "name", "title"]) {
    const value = payload[key];
    if (typeof value === "string" && value.trim()) return value;
  }
  try {
    return JSON.stringify(payload).slice(0, 120);
  } catch {
    // @ignore-catch — 仅用于附件摘要降级展示，失败返回空摘要
    return "";
  }
}
