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

export function downloadDraftHistoryText(text: string, fileName: string): void {
  const blob = new Blob([text], { type: "text/plain;charset=utf-8" });
  const url = URL.createObjectURL(blob);
  const anchor = document.createElement("a");
  anchor.href = url;
  anchor.download = `${fileName.replace(/\.[^.]+$/, "")}-draft-history.txt`;
  anchor.click();
  URL.revokeObjectURL(url);
}
