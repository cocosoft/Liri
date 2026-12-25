/**
 * visionResultText — 提取视觉结果的可复制人类可读文本
 */
export function visionResultToText(data: Record<string, unknown>): string {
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
