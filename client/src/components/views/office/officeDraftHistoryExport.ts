import type {
  OfficeEditOperationRecord,
  OfficeEditSession,
} from "../../../types/office";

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
