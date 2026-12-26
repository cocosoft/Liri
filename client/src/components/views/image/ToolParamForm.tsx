/**
 * ToolParamForm
 * 通用工具参数表单 — 根据工具名动态渲染参数控件（全 i18n）
 */
import { useState, useCallback, useEffect, useRef } from "react";
import { useTranslation } from "react-i18next";
import { getToolSchema } from "./toolRegistry";

export interface ToolParam {
  name: string;
  type: "string" | "number" | "boolean" | "array";
  enum?: string[];
  descriptionKey: string;
  required: boolean;
  default?: unknown;
  /** 条件显示：仅当指定字段匹配指定值（或其中之一）时显示此参数 */
  dependsOn?: { field: string; value: string | string[] };
  /** 条件隐藏：当指定字段匹配指定值时隐藏且不参与必填校验（如 diagnostics 不需要 inputPath） */
  hideWhen?: { field: string; value: string };
}

interface Props {
  toolName: string;
  onSubmit: (args: Record<string, unknown>) => void;
  loading?: boolean;
  /** 从图库选中的图片路径（外部注入） */
  selectedPath?: string | null;
  /** 图库选中路径应写入的字段（inputPath / comparePath） */
  selectedField?: string;
  /** 请求从图库为指定字段选图 */
  onPickField?: (field: string) => void;
  /** 取消/关闭回调 */
  onCancel?: () => void;
}

export default function ToolParamForm({
  toolName,
  onSubmit,
  loading,
  selectedPath,
  selectedField,
  onPickField,
  onCancel,
}: Props) {
  const { t } = useTranslation();
  const schema = getToolSchema(toolName);
  const [values, setValues] = useState<Record<string, unknown>>(() => {
    const initial: Record<string, unknown> = {};
    if (schema) {
      for (const p of schema.params) {
        if (p.default !== undefined) initial[p.name] = p.default;
      }
    }
    return initial;
  });
  const [errors, setErrors] = useState<Record<string, string>>({});

  // 跟踪已填入的路径 + 目标字段（避免重复覆盖用户手动输入；支持 inputPath / comparePath）
  const lastPickedRef = useRef<{ path: string | null; field: string }>({
    path: null,
    field: "inputPath",
  });

  // 外部 selectedPath / selectedField 变化时自动填入对应字段
  useEffect(() => {
    const field = selectedField || "inputPath";
    if (
      selectedPath &&
      (selectedPath !== lastPickedRef.current.path ||
        field !== lastPickedRef.current.field)
    ) {
      lastPickedRef.current = { path: selectedPath, field };
      setValues((prev) => ({ ...prev, [field]: selectedPath }));
    }
  }, [selectedPath, selectedField]);

  const handleChange = useCallback((name: string, value: unknown) => {
    setValues((prev) => ({ ...prev, [name]: value }));
    setErrors((prev) => {
      if (prev[name]) {
        const next = { ...prev };
        delete next[name];
        return next;
      }
      return prev;
    });
  }, []);

  const handleSubmit = (e: React.FormEvent) => {
    e.preventDefault();

    // P0-2: 参数校验
    const newErrors: Record<string, string> = {};
    if (schema) {
      for (const p of schema.params) {
        const hidden =
          p.hideWhen && values[p.hideWhen.field] === p.hideWhen.value;
        if (hidden) continue;
        const val = values[p.name];
        if (p.required && (val === undefined || val === "" || val === null)) {
          newErrors[p.name] = t("image.validationRequired");
        }
      }
    }
    if (Object.keys(newErrors).length > 0) {
      setErrors(newErrors);
      return;
    }

    const cleaned: Record<string, unknown> = {};
    for (const [key, val] of Object.entries(values)) {
      if (val !== "" && val !== undefined && val !== null) cleaned[key] = val;
    }
    onSubmit(cleaned);
  };

  if (!schema) {
    return <div className="text-xs text-gray-500">{t("common.error")}</div>;
  }

  /** 判断参数是否应使用 textarea */
  const isTextarea = (name: string) =>
    /prompt|description|text|watermark/i.test(name);

  /** 判断参数是否应使用 color picker */
  const isColor = (name: string) =>
    /color|background/i.test(name) && !/backgroundColor/.test(name) === false;

  /** 判断数字参数是否应使用 range（有界数值） */
  const isRangeParam = (name: string) =>
    [
      "quality",
      "brightness",
      "contrast",
      "saturation",
      "samplePrecision",
    ].includes(name);

  /** range 参数的边界 */
  const rangeBounds: Record<
    string,
    { min: number; max: number; step: number }
  > = {
    quality: { min: 1, max: 100, step: 1 },
    brightness: { min: -100, max: 100, step: 1 },
    contrast: { min: -100, max: 100, step: 1 },
    saturation: { min: 0, max: 200, step: 1 },
    samplePrecision: { min: 1, max: 10, step: 1 },
  };

  return (
    <form onSubmit={handleSubmit} className="space-y-3">
      <h3 className="text-sm font-medium text-gray-200">
        {t(schema.titleKey)}
      </h3>

      {schema.params.map((param) => {
        // 条件隐藏：命中即不渲染（同时不参与必填校验）
        if (
          param.hideWhen &&
          values[param.hideWhen.field] === param.hideWhen.value
        ) {
          return null;
        }
        // 条件显示：检查 dependsOn（支持单值/多值）
        if (param.dependsOn) {
          const { field, value } = param.dependsOn;
          const fieldValue = values[field];
          const allowed = Array.isArray(value) ? value : [value];
          if (!allowed.includes(String(fieldValue ?? ""))) return null;
        }

        const value = values[param.name];

        return (
          <div key={param.name} className="space-y-1">
            <label className="text-[10px] text-gray-400 flex items-center gap-1">
              {t(param.descriptionKey)}
              {param.required && <span className="text-red-500">*</span>}
            </label>

            {param.type === "boolean" ? (
              <label className="flex items-center gap-2 cursor-pointer">
                <input
                  type="checkbox"
                  checked={value === true}
                  onChange={(e) => handleChange(param.name, e.target.checked)}
                  className="w-3.5 h-3.5 rounded border-gray-600 bg-gray-800 accent-blue-500"
                />
                <span className="text-[10px] text-gray-400">
                  {value ? t("common.yes") : t("common.no")}
                </span>
              </label>
            ) : param.type === "array" ? (
              <input
                type="text"
                value={
                  Array.isArray(value)
                    ? (value as string[]).join(
                        param.name === "points" ? "; " : ", ",
                      )
                    : value !== undefined
                      ? String(value)
                      : ""
                }
                onChange={(e) => {
                  const raw = e.target.value;
                  if (!raw) {
                    handleChange(param.name, []);
                    return;
                  }
                  const items =
                    param.name === "points"
                      ? raw.split(/[;\n]+/)
                      : raw.split(",");
                  handleChange(
                    param.name,
                    items.map((s) => s.trim()).filter(Boolean),
                  );
                }}
                placeholder={
                  param.name === "points"
                    ? "100,200; 300,400"
                    : t(param.descriptionKey)
                }
                className={`w-full bg-gray-800 border rounded px-2 py-1 text-xs text-gray-200 ${errors[param.name] ? "border-red-500" : "border-gray-600"}`}
              />
            ) : param.enum ? (
              <select
                value={String(value ?? param.default ?? "")}
                onChange={(e) => handleChange(param.name, e.target.value)}
                className={`w-full bg-gray-800 border rounded px-2 py-1 text-xs text-gray-200 ${errors[param.name] ? "border-red-500" : "border-gray-600"}`}
              >
                <option value="">-- {t("image.selectOption")} --</option>
                {param.enum.map((opt) => (
                  <option key={opt} value={opt}>
                    {param.name === "action"
                      ? t(`image.actionValues.${opt}`, { defaultValue: opt })
                      : opt}
                  </option>
                ))}
              </select>
            ) : param.type === "number" ? (
              isRangeParam(param.name) && rangeBounds[param.name] ? (
                <div className="flex items-center gap-2">
                  <input
                    type="range"
                    min={rangeBounds[param.name].min}
                    max={rangeBounds[param.name].max}
                    step={rangeBounds[param.name].step}
                    value={
                      value !== undefined
                        ? Number(value)
                        : rangeBounds[param.name].min
                    }
                    onChange={(e) =>
                      handleChange(param.name, Number(e.target.value))
                    }
                    className="flex-1 h-1 accent-blue-500"
                  />
                  <span className="text-[10px] text-gray-300 w-8 text-right shrink-0">
                    {value !== undefined
                      ? String(value)
                      : rangeBounds[param.name].min}
                  </span>
                </div>
              ) : (
                <input
                  type="number"
                  value={value !== undefined ? String(value) : ""}
                  onChange={(e) =>
                    handleChange(
                      param.name,
                      e.target.value ? Number(e.target.value) : undefined,
                    )
                  }
                  placeholder={t(param.descriptionKey)}
                  className={`w-full bg-gray-800 border rounded px-2 py-1 text-xs text-gray-200 ${errors[param.name] ? "border-red-500" : "border-gray-600"}`}
                />
              )
            ) : isColor(param.name) ? (
              <div className="flex items-center gap-2">
                <input
                  type="color"
                  value={value ? String(value) : "#000000"}
                  onChange={(e) => handleChange(param.name, e.target.value)}
                  className="w-6 h-6 rounded border border-gray-600 bg-transparent cursor-pointer p-0"
                />
                <input
                  type="text"
                  value={value !== undefined ? String(value) : ""}
                  onChange={(e) => handleChange(param.name, e.target.value)}
                  placeholder="#RRGGBB"
                  className={`flex-1 bg-gray-800 border rounded px-2 py-1 text-xs text-gray-200 ${errors[param.name] ? "border-red-500" : "border-gray-600"}`}
                />
              </div>
            ) : isTextarea(param.name) ? (
              <textarea
                value={value !== undefined ? String(value) : ""}
                onChange={(e) => handleChange(param.name, e.target.value)}
                placeholder={t(param.descriptionKey)}
                required={param.required}
                rows={3}
                className={`w-full bg-gray-800 border rounded px-2 py-1 text-xs text-gray-200 resize-y ${errors[param.name] ? "border-red-500" : "border-gray-600"}`}
              />
            ) : (
              <input
                type="text"
                value={value !== undefined ? String(value) : ""}
                onChange={(e) => handleChange(param.name, e.target.value)}
                placeholder={t(param.descriptionKey)}
                required={param.required}
                className={`w-full bg-gray-800 border rounded px-2 py-1 text-xs text-gray-200 ${errors[param.name] ? "border-red-500" : "border-gray-600"}`}
              />
            )}
            {(param.name === "inputPath" || param.name === "comparePath") &&
              onPickField && (
                <button
                  type="button"
                  onClick={() => onPickField(param.name)}
                  className={`text-[10px] underline-offset-2 hover:underline bg-transparent border-0 cursor-pointer ${
                    selectedField === param.name
                      ? "text-blue-400"
                      : "text-gray-400 hover:text-gray-200"
                  }`}
                >
                  {t("image.pickFromGallery")}
                </button>
              )}
            {errors[param.name] && (
              <div className="text-[9px] text-red-400">
                {errors[param.name]}
              </div>
            )}
          </div>
        );
      })}

      <div className="flex gap-2">
        <button
          type="submit"
          disabled={loading}
          className="flex-1 bg-blue-600 hover:bg-blue-500 disabled:bg-gray-700 text-white rounded px-3 py-1.5 text-xs cursor-pointer transition-colors border-0"
        >
          {loading ? t("image.executing") : t("image.run")}
        </button>
        <button
          type="button"
          onClick={() => {
            const initial: Record<string, unknown> = {};
            if (schema) {
              for (const p of schema.params) {
                if (p.default !== undefined) initial[p.name] = p.default;
              }
            }
            setValues(initial);
            setErrors({});
          }}
          disabled={loading}
          className="px-3 py-1.5 rounded text-xs border-0 cursor-pointer bg-gray-700/60 text-gray-300 hover:bg-gray-600/50 disabled:opacity-40"
        >
          {t("common.reset")}
        </button>
        {onCancel && (
          <button
            type="button"
            onClick={onCancel}
            disabled={loading}
            className="px-3 py-1.5 rounded text-xs border-0 cursor-pointer bg-gray-700/40 text-gray-400 hover:bg-gray-600/40 disabled:opacity-40"
          >
            ✕
          </button>
        )}
      </div>
    </form>
  );
}
