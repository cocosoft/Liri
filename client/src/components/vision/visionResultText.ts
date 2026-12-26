/**
 * visionResultText — 提取视觉结果的可复制/可下载文本
 */
export function visionResultToText(data: Record<string, unknown>): string {
  if (Array.isArray(data.pdfPages)) {
    return data.pdfPages
      .map((rawPage, idx) => {
        const page = (rawPage ?? {}) as Record<string, unknown>;
        const pageNo = typeof page.page === "number" ? page.page : idx + 1;
        return `Page ${pageNo}\n${visionResultToText(page)}`;
      })
      .join("\n\n");
  }
  const summary = data.summary;
  if (typeof summary === "string" && summary.trim()) {
    const lines = [summary.trim()];
    const frames = Array.isArray(data.frames)
      ? (data.frames as Array<{
          index?: number;
          timestamp?: number;
          analysis?: string;
        }>)
      : [];
    for (let i = 0; i < frames.length; i += 1) {
      const frame = frames[i];
      const ts = Number.isFinite(frame.timestamp)
        ? Math.max(0, Math.floor(frame.timestamp as number))
        : 0;
      const mm = Math.floor(ts / 60);
      const ss = String(ts % 60).padStart(2, "0");
      lines.push(
        `[${frame.index ?? i + 1}] ${mm}:${ss} ${frame.analysis ?? ""}`,
      );
    }
    return lines.join("\n");
  }
  for (const key of ["description", "analysis", "text"] as const) {
    const value = data[key];
    if (typeof value === "string" && value.trim()) return value;
  }
  return JSON.stringify(data, null, 2);
}

/** 触发浏览器下载文本文件（不可用环境静默忽略） */
export function downloadVisionText(filename: string, text: string): void {
  try {
    const blob = new Blob([text], { type: "text/plain;charset=utf-8" });
    const url = URL.createObjectURL(blob);
    const a = document.createElement("a");
    a.href = url;
    a.download = filename;
    document.body.appendChild(a);
    a.click();
    a.remove();
    setTimeout(() => URL.revokeObjectURL(url), 1000);
  } catch {
    // @ignore-catch — 非浏览器环境/下载不可用时忽略
  }
}
