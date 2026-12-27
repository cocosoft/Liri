import type { ModelInfo } from "../../types";

/**
 * 模型列表关键词过滤（Issue #469）。
 * 匹配显示名称/模型ID/供应商/类型/能力标签，大小写不敏感、忽略首尾空白。
 * 空查询返回原数组（保持引用，避免无谓重渲染）。
 */
export function filterModels(models: ModelInfo[], query: string): ModelInfo[] {
  const q = query.trim().toLowerCase();
  if (!q) return models;
  return models.filter((m) =>
    [m.name, m.modelId, m.provider, m.type, ...(m.capabilities ?? [])].some(
      (v) => typeof v === "string" && v.toLowerCase().includes(q),
    ),
  );
}
