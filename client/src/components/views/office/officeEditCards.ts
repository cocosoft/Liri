/**
 * 从助手消息的 tool_call 块提取 office:edit 改动卡片（阶段 2，2026-12-25）
 *
 * 数据源：工具结果对象（`data` 经 safeStringify 落盘；前端内联截断时由
 * `parseToolResultObject` 从全量结果缓存兜底）。只认结构化字段（CS02），
 * 不解析助手自然语言文案。
 */
import type { Message } from "../../../types";
import type {
  OfficeEditCard,
  OfficeEditChangeSummary,
} from "../../../types/office";
import { parseToolResultObject } from "../../../stores/chat/chat-message-shared";

const OFFICE_EDIT_TOOL_NAMES = new Set([
  "office:edit",
  "office_edit",
  "doc_edit",
  "pdf",
]);

function fileNameOf(filePath: string): string {
  const parts = filePath.split(/[\\/]/);
  return parts[parts.length - 1] || filePath;
}

function asStringArray(value: unknown): string[] | undefined {
  if (!Array.isArray(value)) return undefined;
  const items = value.filter((item): item is string => typeof item === "string");
  return items.length > 0 ? items : undefined;
}

function normalizeSummary(raw: unknown): OfficeEditChangeSummary | null {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return null;
  const s = raw as Record<string, unknown>;
  if (typeof s.summary !== "string" || !s.summary.trim()) return null;
  const summary: OfficeEditChangeSummary = {
    mode: s.mode === "text" ? "text" : "coarse",
    changed: s.changed === true,
    summary: s.summary,
    ...(typeof s.beforeBytes === "number"
      ? { beforeBytes: s.beforeBytes }
      : {}),
    ...(typeof s.afterBytes === "number" ? { afterBytes: s.afterBytes } : {}),
    ...(typeof s.addedCount === "number"
      ? { addedCount: s.addedCount }
      : {}),
    ...(typeof s.removedCount === "number"
      ? { removedCount: s.removedCount }
      : {}),
  };
  const additions = asStringArray(s.additions);
  if (additions) summary.additions = additions;
  const removals = asStringArray(s.removals);
  if (removals) summary.removals = removals;
  if (typeof s.note === "string" && s.note) summary.note = s.note;
  return summary;
}

function cardFromToolCall(toolCall: {
  id?: string;
  name?: string;
  result?: unknown;
  error?: string;
}): OfficeEditCard | null {
  if (!toolCall.name || !OFFICE_EDIT_TOOL_NAMES.has(toolCall.name)) return null;
  if (toolCall.error) return null;
  const parsed = parseToolResultObject(toolCall.result, toolCall.id);
  if (!parsed || parsed.success !== true) return null;
  const fileRaw =
    typeof parsed.file === "string" && parsed.file
      ? parsed.file
      : typeof parsed.filePath === "string" && parsed.filePath
        ? parsed.filePath
        : "";
  if (!fileRaw) return null;
  const changeSummary = normalizeSummary(parsed.changeSummary);
  if (!changeSummary) return null;
  const op = typeof parsed.op === "string" ? parsed.op : "edit";
  const id =
    typeof toolCall.id === "string" && toolCall.id
      ? toolCall.id
      : `${fileRaw}:${op}:${changeSummary.summary}`;
  return {
    id,
    file: fileRaw,
    fileName: fileNameOf(fileRaw),
    op,
    saveMode:
      parsed.saveMode === "overwrite"
        ? "overwrite"
        : parsed.saveMode === "draft"
          ? "draft"
          : "copy",
    overwritten:
      parsed.overwritten === true || parsed.saveMode === "overwrite",
    changeSummary,
    ...(typeof parsed.diffRef === "string" && parsed.diffRef
      ? { diffRef: parsed.diffRef }
      : {}),
    ...(typeof parsed.reference === "string" && parsed.reference
      ? { reference: parsed.reference }
      : {}),
    ...(typeof parsed.editSessionId === "string" && parsed.editSessionId
      ? { editSessionId: parsed.editSessionId }
      : {}),
    ...(typeof parsed.revision === "number"
      ? { revision: parsed.revision }
      : {}),
  };
}

/** 从一条助手消息（blocks / tool_calls）提取全部 office:edit 改动卡片（按出现顺序去重） */
export function extractOfficeEditCards(
  message: Pick<Message, "blocks" | "tool_calls">,
): OfficeEditCard[] {
  const cards: OfficeEditCard[] = [];
  const seen = new Set<string>();
  const visit = (toolCall: {
    id?: string;
    name?: string;
    result?: unknown;
    error?: string;
  }) => {
    const card = cardFromToolCall(toolCall);
    if (!card || seen.has(card.id)) return;
    seen.add(card.id);
    cards.push(card);
  };
  for (const block of message.blocks ?? []) {
    if (block.type !== "tool_call" || !block.toolCall) continue;
    visit(block.toolCall);
  }
  for (const toolCall of message.tool_calls ?? []) {
    visit(toolCall);
  }
  return cards;
}
