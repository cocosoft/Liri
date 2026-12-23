/**
 * 阶段 P2/P3（2026-12-22）：影子对比（旧 messages.jsonl 投影 vs 新内核事件派生）。
 *
 * 纯函数、零 I/O：输入旧会话投影消息与新内核事件流，逐消息/计数输出可定位差异，
 * 供影子运行/迁移预检判断新内核派生是否与旧事实一致。
 */
import { computeConversationCounts } from "@openliri/infra/utils/sessionCounts";
import type { ConversationCounts } from "@openliri/infra/utils/sessionCounts";
import type { LiriEvent } from "../types/events";
import type { UnifiedMessage } from "../types/UnifiedMessage";
import { deriveSessionSurface } from "./SessionSurfaceProjection";
import type { SessionProjectionOverlay } from "./SessionMessageProjectionOverlay";

export type ShadowIssueKind =
  | "missing-in-derived"
  | "extra-in-derived"
  | "role-mismatch"
  | "content-mismatch"
  | "counts-mismatch";

export interface ShadowComparisonIssue {
  kind: ShadowIssueKind;
  messageId?: string;
  legacyRole?: string;
  derivedRole?: string;
  legacyContent?: string;
  derivedContent?: string;
  legacyMessageCount?: number;
  derivedMessageCount?: number;
  legacyRoundCount?: number;
  derivedRoundCount?: number;
}

export interface ShadowComparisonReport {
  ok: boolean;
  legacyCount: number;
  derivedCount: number;
  legacyCounts: ConversationCounts;
  derivedCounts: ConversationCounts;
  issues: ShadowComparisonIssue[];
}

function messageText(content: unknown): string {
  if (typeof content === "string") return content;
  if (Array.isArray(content)) {
    return content
      .filter(
        (block): block is { type: string; text?: string } =>
          Boolean(block) &&
          typeof block === "object" &&
          (block as { type?: unknown }).type === "text",
      )
      .map((block) => (typeof block.text === "string" ? block.text : ""))
      .join("");
  }
  return "";
}

function normalizeText(text: string): string {
  // 旧投影内容可能带前后空白差异；比较前做稳定归一化（不改写原文，仅对比口径）
  return text.replace(/\r\n/g, "\n").trim();
}

export function compareLegacyMessagesWithKernelEvents(
  legacyMessages: readonly UnifiedMessage[],
  events: readonly LiriEvent[],
  overlay?: SessionProjectionOverlay | null,
): ShadowComparisonReport {
  const derived = deriveSessionSurface(events, overlay).messages;
  const legacyCounts = computeConversationCounts(
    legacyMessages as unknown as Array<{ role?: string }>,
  );
  const derivedCounts = computeConversationCounts(
    derived as Array<{ role?: string }>,
  );
  const issues: ShadowComparisonIssue[] = [];

  const legacyById = new Map<string, UnifiedMessage>();
  for (const message of legacyMessages) {
    if (typeof message.id !== "string" || !message.id) continue;
    legacyById.set(message.id, message);
  }
  const derivedById = new Map<string, (typeof derived)[number]>();
  for (const message of derived) {
    derivedById.set(message.id, message);
  }

  for (const [id, legacy] of legacyById) {
    const fromEvents = derivedById.get(id);
    if (!fromEvents) {
      issues.push({ kind: "missing-in-derived", messageId: id });
      continue;
    }
    const legacyRole = typeof legacy.role === "string" ? legacy.role : "";
    if (legacyRole !== fromEvents.role) {
      issues.push({
        kind: "role-mismatch",
        messageId: id,
        legacyRole,
        derivedRole: fromEvents.role,
      });
    }
    const legacyText = normalizeText(messageText(legacy.content));
    const derivedText = normalizeText(fromEvents.content ?? "");
    if (legacyText !== derivedText) {
      issues.push({
        kind: "content-mismatch",
        messageId: id,
        legacyContent: legacyText.slice(0, 200),
        derivedContent: derivedText.slice(0, 200),
      });
    }
  }
  for (const id of derivedById.keys()) {
    if (!legacyById.has(id)) {
      issues.push({ kind: "extra-in-derived", messageId: id });
    }
  }

  const countsMatch =
    legacyCounts.messageCount === derivedCounts.messageCount &&
    legacyCounts.roundCount === derivedCounts.roundCount;
  if (!countsMatch) {
    issues.push({
      kind: "counts-mismatch",
      legacyMessageCount: legacyCounts.messageCount,
      derivedMessageCount: derivedCounts.messageCount,
      legacyRoundCount: legacyCounts.roundCount,
      derivedRoundCount: derivedCounts.roundCount,
    });
  }

  return {
    ok: issues.length === 0,
    legacyCount: legacyMessages.length,
    derivedCount: derived.length,
    legacyCounts,
    derivedCounts,
    issues,
  };
}
