/**
 * toolResultImages — 归一化工具结果图片引用（客户端展示用）
 */
import type { ToolResultImageRef } from "@/types";

export function normalizeToolResultImages(
  value: unknown,
): ToolResultImageRef[] | undefined {
  if (!Array.isArray(value)) return undefined;
  const images: ToolResultImageRef[] = [];
  for (const item of value) {
    if (!item || typeof item !== "object") continue;
    const raw = item as Record<string, unknown>;
    if (typeof raw.path !== "string" || !raw.path.trim()) continue;
    images.push({
      path: raw.path,
      ...(typeof raw.mimeType === "string" ? { mimeType: raw.mimeType } : {}),
      ...(typeof raw.width === "number" ? { width: raw.width } : {}),
      ...(typeof raw.height === "number" ? { height: raw.height } : {}),
      ...(typeof raw.caption === "string" ? { caption: raw.caption } : {}),
    });
  }
  return images.length > 0 ? images : undefined;
}
