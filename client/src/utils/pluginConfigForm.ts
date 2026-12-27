import type {
  PluginConfigItem,
  PluginConfigView,
} from "../services/pluginMarketplaceService";

export type PluginConfigDraft = Record<string, string>;

export type PluginConfigPatchResult =
  | { ok: true; values: Record<string, unknown> }
  | { ok: false; errors: string[] };

/** 将后端配置视图转为可编辑草稿（全部以字符串承载，保存时按 type 转换）。 */
export function initialPluginConfigDraft(
  view: PluginConfigView,
): PluginConfigDraft {
  const draft: PluginConfigDraft = {};
  for (const item of view.items) {
    const value = item.value;
    if (item.type === "boolean") {
      draft[item.key] = value === true ? "true" : "false";
    } else if (item.type === "select") {
      const raw = value === undefined || value === null ? "" : String(value);
      const optionValues = item.options?.map((option) => option.value) ?? [];
      draft[item.key] =
        optionValues.length > 0 && !optionValues.includes(raw)
          ? optionValues[0]!
          : raw;
    } else if (item.type === "array" || item.type === "object") {
      draft[item.key] =
        value === undefined ? "" : JSON.stringify(value, null, 2);
    } else if (value === undefined || value === null) {
      draft[item.key] = "";
    } else {
      draft[item.key] = String(value);
    }
  }
  return draft;
}

/** 按配置项 type 转换草稿并校验，返回可提交给 PUT config 的 patch。 */
export function buildPluginConfigPatch(
  items: PluginConfigItem[],
  draft: PluginConfigDraft,
): PluginConfigPatchResult {
  const values: Record<string, unknown> = {};
  const errors: string[] = [];

  for (const item of items) {
    const raw = draft[item.key] ?? "";
    const trimmed = raw.trim();

    switch (item.type) {
      case "boolean": {
        values[item.key] = raw === "true";
        break;
      }
      case "number": {
        if (trimmed === "") {
          if (item.required) {
            errors.push(`${item.label}: 必填`);
          }
          break;
        }
        const parsed = Number(trimmed);
        if (!Number.isFinite(parsed)) {
          errors.push(`${item.label}: 请输入有效数字`);
        } else {
          values[item.key] = parsed;
        }
        break;
      }
      case "array":
      case "object": {
        if (trimmed === "") {
          values[item.key] = item.type === "array" ? [] : {};
          break;
        }
        try {
          const parsed: unknown = JSON.parse(raw);
          if (item.type === "array" && !Array.isArray(parsed)) {
            errors.push(`${item.label}: 必须是 JSON 数组`);
          } else if (
            item.type === "object" &&
            (parsed === null ||
              typeof parsed !== "object" ||
              Array.isArray(parsed))
          ) {
            errors.push(`${item.label}: 必须是 JSON 对象`);
          } else {
            values[item.key] = parsed;
          }
        } catch {
          errors.push(`${item.label}: JSON 格式无效`);
        }
        break;
      }
      case "string":
      case "select":
      default: {
        if (item.required && trimmed === "") {
          errors.push(`${item.label}: 必填`);
          break;
        }
        values[item.key] = raw;
        break;
      }
    }
  }

  if (errors.length > 0) return { ok: false, errors };
  return { ok: true, values };
}
