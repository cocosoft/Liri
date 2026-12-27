import type { UpdateModelParams } from "../../services/modelService";

/** 将 DB capabilities 数组转为编辑框文本（逗号分隔） */
export function formatCapabilities(caps?: string[] | null): string {
  return (caps ?? []).join(", ");
}

/** 解析能力输入框（支持中英文逗号），空输入返回 [] */
export function parseCapabilities(text: string): string[] {
  return text
    .split(/[,，]/)
    .map((s) => s.trim())
    .filter(Boolean);
}

/**
 * 内联编辑提交参数。
 * capabilities 始终显式传数组（空数组 = 清空），不能传 undefined（后端会视为保留旧值）。
 */
export function buildInlineModelUpdate(
  capabilitiesText: string,
  maxPixelsText: string,
): UpdateModelParams {
  const trimmed = maxPixelsText.trim();
  return {
    capabilities: parseCapabilities(capabilitiesText),
    maxPixels: trimmed ? parseInt(trimmed, 10) || 0 : 0,
  };
}
