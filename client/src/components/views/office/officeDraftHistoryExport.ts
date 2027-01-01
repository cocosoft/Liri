import type {
  OfficeEditOperationRecord,
  OfficeEditSession,
} from "../../../types/office";

/** 格式化草稿操作时间（本地时区）；short 为 HH:mm，full 为 YYYY-MM-DD HH:mm:ss。 */
export function formatDraftOperationTime(
  timestamp: number,
  options?: { full?: boolean },
): string {
  const date = new Date(timestamp);
  if (!Number.isFinite(timestamp) || Number.isNaN(date.getTime())) return "";
  const pad = (value: number) => String(value).padStart(2, "0");
  const datePart = `${date.getFullYear()}-${pad(date.getMonth() + 1)}-${pad(date.getDate())}`;
  const timePart = `${pad(date.getHours())}:${pad(date.getMinutes())}:${pad(date.getSeconds())}`;
  return options?.full ? `${datePart} ${timePart}` : timePart.slice(0, 5);
}

export type DraftHistoryOriginFilter = "all" | "ai" | "user";
export type DraftHistoryTimeFilter = "all" | "1h" | "today" | "7d";

/** 按来源与时间范围过滤草稿操作记录。 */
export function filterDraftHistoryOperations<
  T extends Pick<
    OfficeEditOperationRecord,
    | "origin"
    | "timestamp"
    | "op"
    | "summary"
    | "changeSummary"
    | "reference"
  >,
>(
  operations: T[],
  options: {
    origin: DraftHistoryOriginFilter;
    time: DraftHistoryTimeFilter;
    now?: number;
    keyword?: string;
  },
): T[] {
  const now = options.now ?? Date.now();
  let minTimestamp = Number.NEGATIVE_INFINITY;
  if (options.time === "1h") {
    minTimestamp = now - 60 * 60 * 1000;
  } else if (options.time === "7d") {
    minTimestamp = now - 7 * 24 * 60 * 60 * 1000;
  } else if (options.time === "today") {
    const startOfDay = new Date(now);
    startOfDay.setHours(0, 0, 0, 0);
    minTimestamp = startOfDay.getTime();
  }
  const keyword = (options.keyword ?? "").trim().toLowerCase();
  return operations.filter((operation) => {
    if (options.origin !== "all" && operation.origin !== options.origin) {
      return false;
    }
    if (operation.timestamp < minTimestamp) return false;
    if (!keyword) return true;
    const summary = operation.changeSummary;
    const haystack = [
      operation.op,
      operation.summary,
      operation.reference ?? "",
      summary?.summary ?? "",
      summary?.note ?? "",
      ...(summary?.additions ?? []),
      ...(summary?.removals ?? []),
    ]
      .join("\n")
      .toLowerCase();
    return haystack.includes(keyword);
  });
}

/** 将草稿修订历史格式化为可读文本（用于复制/导出留档）。 */
export function formatDraftHistoryText(
  session: Pick<OfficeEditSession, "fileName" | "revision" | "operations">,
): string {
  const lines: string[] = [
    `${session.fileName} · 草稿修订历史 (revision ${session.revision})`,
  ];
  for (const operation of session.operations as OfficeEditOperationRecord[]) {
    const origin = operation.origin === "ai" ? "AI" : "人工";
    lines.push(`#${operation.revision} [${origin}] ${operation.summary || operation.op}`);
    const summary = operation.changeSummary;
    for (const line of summary?.removals ?? []) {
      lines.push(`- ${line}`);
    }
    for (const line of summary?.additions ?? []) {
      lines.push(`+ ${line}`);
    }
    if (summary?.note) lines.push(`备注: ${summary.note}`);
    if (operation.reference) lines.push(`定位: ${operation.reference}`);
  }
  return lines.join("\n");
}

/** 以结构化 JSON 导出草稿操作记录（保留 changeSummary / reference / timestamp）。 */
export function formatDraftHistoryJson(
  session: Pick<OfficeEditSession, "fileName" | "revision" | "operations">,
): string {
  return JSON.stringify(
    {
      fileName: session.fileName,
      revision: session.revision,
      operations: (session.operations as OfficeEditOperationRecord[]).map(
        (operation) => ({
          revision: operation.revision,
          origin: operation.origin,
          op: operation.op,
          summary: operation.summary,
          timestamp: operation.timestamp,
          ...(operation.changeSummary
            ? { changeSummary: operation.changeSummary }
            : {}),
          ...(operation.reference
            ? { reference: operation.reference }
            : {}),
          ...(operation.sourceToolUseId
            ? { sourceToolUseId: operation.sourceToolUseId }
            : {}),
        }),
      ),
    },
    null,
    2,
  );
}

function downloadTextFile(
  text: string,
  fileName: string,
  mimeType: string,
  suffix: string,
): void {
  const blob = new Blob([text], { type: mimeType });
  const url = URL.createObjectURL(blob);
  const anchor = document.createElement("a");
  anchor.href = url;
  anchor.download = `${fileName.replace(/\.[^.]+$/, "")}-draft-history.${suffix}`;
  anchor.click();
  URL.revokeObjectURL(url);
}

export function downloadDraftHistoryText(text: string, fileName: string): void {
  downloadTextFile(text, fileName, "text/plain;charset=utf-8", "txt");
}

export function downloadDraftHistoryJson(text: string, fileName: string): void {
  downloadTextFile(text, fileName, "application/json;charset=utf-8", "json");
}
