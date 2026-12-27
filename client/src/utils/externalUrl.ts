/**
 * 外部链接协议校验：仅允许 http/https，防止市场元数据中的 javascript:/data: 注入。
 */
export function safeExternalHttpUrl(
  raw: string | undefined | null,
): string | null {
  if (!raw) return null;
  const trimmed = raw.trim();
  if (!trimmed) return null;
  try {
    const url = new URL(trimmed);
    if (url.protocol !== "http:" && url.protocol !== "https:") return null;
    return url.toString();
  } catch {
    return null;
  }
}
