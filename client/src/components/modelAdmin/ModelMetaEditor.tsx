import { useState, useEffect, useMemo } from "react";
import { useTranslation } from "react-i18next";
import { modelService } from "../../services/modelService";
import type { UpdateModelParams } from "../../services/modelService";
import { modelAdminService } from "../../services/modelAdminService";
import { configService } from "../../services/configService";
import { capabilityService } from "../../services/capabilityService";
import { handleClientError } from "../../utils/handleError";
import type { ModelInfo } from "../../types";
import type {
  ModelCapabilityDefinition,
  CapabilityCategoryDefinition,
} from "../../services/capabilityService";

interface ModelMetaEditorProps {
  /** 当前模型（DB 事实源；id 为 UUID，modelId 为规范模型名） */
  model: ModelInfo;
  onClose: () => void;
  onSaved: () => void;
}

interface FormState {
  displayName: string;
  contextWindow: string;
  maxOutputTokens: string;
  imagePixelBudget: string;
  imageMaxBytes: string;
  inputPrice: string;
  outputPrice: string;
  cacheReadPrice: string;
  cacheWritePrice: string;
  capabilities: string[];
}

interface ImageOverrideState {
  pixelBudget: number | undefined;
  maxBytes: number | undefined;
}

function numberText(value: number | undefined): string {
  return value === undefined ? "" : String(value);
}

function parsePositiveInt(raw: unknown): number | undefined {
  const text =
    typeof raw === "number"
      ? String(raw)
      : typeof raw === "string"
        ? raw.trim()
        : "";
  if (!text) return undefined;
  const num = Number(text);
  if (!Number.isFinite(num) || num < 1) return undefined;
  return Math.floor(num);
}

function ModelMetaEditor({ model, onClose, onSaved }: ModelMetaEditorProps) {
  const { t } = useTranslation();
  const [form, setForm] = useState<FormState>(() => ({
    displayName: model.name || model.modelId,
    contextWindow: String(model.context_length ?? 200000),
    maxOutputTokens: String(model.maxOutputTokens ?? 16384),
    imagePixelBudget: "",
    imageMaxBytes: "",
    inputPrice: numberText(model.pricing?.inputPer1M),
    outputPrice: numberText(model.pricing?.outputPer1M),
    cacheReadPrice: numberText(model.pricing?.cacheReadPer1M),
    cacheWritePrice: numberText(model.pricing?.cacheWritePer1M),
    capabilities: [...(model.capabilities ?? [])],
  }));
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [loaded, setLoaded] = useState(false);
  const [initialImage, setInitialImage] = useState<ImageOverrideState>({
    pixelBudget: undefined,
    maxBytes: undefined,
  });
  const [capabilities, setCapabilities] = useState<ModelCapabilityDefinition[]>(
    [],
  );
  // 分类定义列表（含服务端下发的 labelKey）—— 分类显示名的唯一来源，见 getCategoryName
  const [categories, setCategories] = useState<CapabilityCategoryDefinition[]>(
    [],
  );
  const [capabilitiesLoaded, setCapabilitiesLoaded] = useState(false);
  /** 能力列表加载失败（用于在"能力"区如实报错，而不是静默空白；见下方渲染） */
  const [capabilitiesLoadFailed, setCapabilitiesLoadFailed] = useState(false);

  // 仅图片预算覆盖仍走 config（运行期 modelImageLimits 读取此 key），
  // key 必须是规范 modelId（模型名），不能是 UUID。
  useEffect(() => {
    const loadImageOverrides = async () => {
      try {
        const ids = Array.from(
          new Set([model.modelId, encodeURIComponent(model.modelId)]),
        );
        const prefixes = ids.map((id) => `models.overrides.${id}.`);
        const all = await configService.list();
        const existing: Record<string, unknown> = {};
        for (const [k, v] of Object.entries(all)) {
          const prefix = prefixes.find((p) => k.startsWith(p));
          if (prefix) {
            existing[k.slice(prefix.length)] = v;
          }
        }
        const pixelBudget = parsePositiveInt(existing.imagePixelBudget);
        const maxBytes = parsePositiveInt(existing.imageMaxBytes);
        setInitialImage({ pixelBudget, maxBytes });
        setForm((prev) => ({
          ...prev,
          imagePixelBudget:
            pixelBudget !== undefined ? String(pixelBudget) : "",
          imageMaxBytes: maxBytes !== undefined ? String(maxBytes) : "",
        }));
      } catch (e) {
        handleClientError(e, {
          module: "components:modelAdmin:ModelMetaEditor",
          action: "loadImageOverrides",
        });
        // 加载失败使用空值（不伪造配置）
      } finally {
        setLoaded(true);
      }
    };
    loadImageOverrides();
  }, [model.modelId]);

  // 加载分类定义列表（分类显示名的唯一来源；服务端下发 labelKey）
  useEffect(() => {
    const loadCategories = async () => {
      try {
        setCategories(await capabilityService.getCategories());
      } catch (e) {
        handleClientError(e, {
          module: "components:modelAdmin:ModelMetaEditor",
          action: "loadCategories",
        });
        // 加载失败 ⇒ 分类显示名退回分类键（由 getCategoryDisplayNameByKey 兜底），不阻塞编辑
      }
    };
    loadCategories();
  }, []);

  // 加载能力定义列表（从服务端动态获取）；模型能力本身以 DB model.capabilities 为准
  useEffect(() => {
    const loadCapabilities = async () => {
      try {
        const result = await capabilityService.getCapabilitiesCached();
        setCapabilities(result || []);
      } catch (e) {
        handleClientError(e, {
          module: "components:modelAdmin:ModelMetaEditor",
          action: "loadCapabilities",
        });
        // 2026-10-16（台账 `CAPS-CAPABILITY-PRESET-CLEANUP`）：**不再注入伪造的能力列表**
        // （原实现为 10 项硬编码；它是服务端 28 项能力的部分副本、无 labelKey ⇒ 只能显示英文
        // labelFallback，且 `sortOrder`/`isDefault` 是编的 ⇒ 让「后端不可用」看起来像「功能正常」）。
        // 现约定：加载失败 ⇒ 保持空列表 + **置 capabilitiesLoadFailed 让"能力"区如实报错**
        // （此前删掉假数据后会渲染成一片空白，读起来像"这个模型没有任何能力"）。
        setCapabilitiesLoadFailed(true);
      } finally {
        setCapabilitiesLoaded(true);
      }
    };
    loadCapabilities();
  }, []);

  // 将能力按分类分组
  //
  // 分类**顺序与键集来自服务端**（`categories[].sortOrder`，真源 `CATEGORY_ORDER`）——
  // 2026-10-16（台账 `CAPS-CATEGORY-LABEL-SINGLE-SOURCE`）：原为组件内硬编码
  // `["core","vision","media","tools","special"]`（客户端又一份分类键集副本）。
  const capabilitiesByCategory = useMemo(() => {
    const grouped: Record<string, ModelCapabilityDefinition[]> = {};
    for (const cat of [...categories]
      .sort((a, b) => a.sortOrder - b.sortOrder)
      .map((c) => c.key)) {
      grouped[cat] = [];
    }

    for (const cap of capabilities) {
      if (grouped[cap.category]) {
        grouped[cap.category].push(cap);
      } else {
        grouped[cap.category] = [cap];
      }
    }

    // 按 sortOrder 排序
    for (const cat in grouped) {
      grouped[cat].sort((a, b) => a.sortOrder - b.sortOrder);
    }

    return grouped;
  }, [capabilities, categories]);

  // 获取分类显示名称
  //
  // 2026-10-16（台账 `CAPS-CATEGORY-LABEL-SINGLE-SOURCE`）：原实现自建 `known` 键集 + 私有
  // `t('capability.category.' + key)` —— 前者是**客户端第三份分类键集副本**，后者把
  // i18n 键约定抄进了组件。现统一走服务端下发的 `labelKey`（经 `capabilityService` 解析）。
  const getCategoryName = (categoryKey: string): string =>
    capabilityService.getCategoryDisplayNameByKey(categories, categoryKey, t);

  const handleChange = (field: keyof FormState, value: string | string[]) => {
    setForm((prev) => ({ ...prev, [field]: value }));
  };

  const toggleCapability = (cap: string) => {
    setForm((prev) => ({
      ...prev,
      capabilities: prev.capabilities.includes(cap)
        ? prev.capabilities.filter((c) => c !== cap)
        : [...prev.capabilities, cap],
    }));
  };

  const handleSave = async () => {
    setError(null);
    const contextText = form.contextWindow.trim();
    const contextWindow = contextText ? Number(contextText) : undefined;
    if (
      contextText &&
      (contextWindow === undefined ||
        !Number.isInteger(contextWindow) ||
        contextWindow <= 0)
    ) {
      setError(t("model.invalidInput"));
      return;
    }
    const maxOutText = form.maxOutputTokens.trim();
    const maxOutputTokens = maxOutText ? Number(maxOutText) : undefined;
    if (
      maxOutText &&
      (maxOutputTokens === undefined ||
        !Number.isInteger(maxOutputTokens) ||
        maxOutputTokens <= 0)
    ) {
      setError(t("model.invalidInput"));
      return;
    }

    // 仅当价格值实际变化时才提交对应字段，避免保存其它元数据时把
    // pricingSource 误置为 manual（后端遇到价格字段即判手工配置）。
    const priceFields: Array<{
      key: keyof UpdateModelParams;
      text: string;
      original: number;
    }> = [
      {
        key: "inputCostPerMillion",
        text: form.inputPrice,
        original: model.pricing?.inputPer1M ?? 0,
      },
      {
        key: "outputCostPerMillion",
        text: form.outputPrice,
        original: model.pricing?.outputPer1M ?? 0,
      },
      {
        key: "cacheReadCostPerMillion",
        text: form.cacheReadPrice,
        original: model.pricing?.cacheReadPer1M ?? 0,
      },
      {
        key: "cacheWriteCostPerMillion",
        text: form.cacheWritePrice,
        original: model.pricing?.cacheWritePer1M ?? 0,
      },
    ];
    const priceUpdates: Array<{ key: keyof UpdateModelParams; value: number }> =
      [];
    for (const { key, text, original } of priceFields) {
      const trimmed = text.trim();
      const parsed = trimmed === "" ? 0 : Number(trimmed);
      if (!Number.isFinite(parsed) || parsed < 0) {
        setError(t("model.invalidInput"));
        return;
      }
      if (parsed !== original) priceUpdates.push({ key, value: parsed });
    }

    const pixelRaw = form.imagePixelBudget.trim();
    const pixelBudget = pixelRaw ? parsePositiveInt(pixelRaw) : undefined;
    if (
      pixelRaw &&
      (pixelBudget === undefined || !Number.isInteger(Number(pixelRaw)))
    ) {
      setError(t("model.invalidInput"));
      return;
    }
    const maxBytesRaw = form.imageMaxBytes.trim();
    const maxBytes = maxBytesRaw ? parsePositiveInt(maxBytesRaw) : undefined;
    if (
      maxBytesRaw &&
      (maxBytes === undefined || !Number.isInteger(Number(maxBytesRaw)))
    ) {
      setError(t("model.invalidInput"));
      return;
    }

    setSaving(true);
    try {
      const params: UpdateModelParams = {
        displayName: form.displayName.trim() || model.modelId,
        capabilities: form.capabilities,
      };
      if (contextWindow !== undefined) params.contextWindow = contextWindow;
      if (maxOutputTokens !== undefined) {
        params.maxOutputTokens = maxOutputTokens;
      }
      for (const { key, value } of priceUpdates) {
        (params as Record<string, unknown>)[key] = value;
      }

      await modelService.update(model.id, params);

      const imageChanged =
        pixelBudget !== initialImage.pixelBudget ||
        maxBytes !== initialImage.maxBytes;
      if (imageChanged) {
        const hadOverride =
          initialImage.pixelBudget !== undefined ||
          initialImage.maxBytes !== undefined;
        if (hadOverride) {
          await modelAdminService.deleteModelOverride(model.modelId);
        }
        const override: Record<string, number> = {};
        if (pixelBudget !== undefined) override.imagePixelBudget = pixelBudget;
        if (maxBytes !== undefined) override.imageMaxBytes = maxBytes;
        if (Object.keys(override).length > 0) {
          await modelAdminService.saveModelOverride(model.modelId, override);
        }
      }

      onSaved();
      onClose();
    } catch (e) {
      setError(e instanceof Error ? e.message : t("model.saveFailed"));
    } finally {
      setSaving(false);
    }
  };

  const hasImageOverride =
    initialImage.pixelBudget !== undefined ||
    initialImage.maxBytes !== undefined;

  const handleReset = async () => {
    setSaving(true);
    try {
      await modelAdminService.deleteModelOverride(model.modelId);
      onSaved();
      onClose();
    } catch (e) {
      setError(
        e instanceof Error ? e.message : t("model.clearImageOverrideFailed"),
      );
    } finally {
      setSaving(false);
    }
  };

  return (
    <div
      className="fixed inset-0 z-50 flex items-center justify-center bg-black/40"
      onClick={onClose}
    >
      <div
        className="bg-white dark:bg-gray-800 rounded-xl shadow-xl w-full max-w-lg mx-4 p-6 max-h-[80vh] overflow-y-auto"
        onClick={(e) => e.stopPropagation()}
      >
        {!loaded || !capabilitiesLoaded ? (
          <div className="py-8 text-center text-gray-400 text-sm">
            {t("common.loading")}
          </div>
        ) : (
          <>
            <h3 className="text-lg font-semibold text-gray-900 dark:text-gray-100 mb-1">
              {t("model.editModelTitle", {
                id: model.name || model.modelId,
              })}
            </h3>
            <p className="text-xs text-gray-400 dark:text-gray-500 mb-4">
              {t("model.overrideHint")}
            </p>

            {error && (
              <div className="mb-4 px-3 py-2 bg-red-50 dark:bg-red-900/20 border border-red-200 dark:border-red-800 rounded-lg text-red-700 dark:text-red-400 text-xs">
                {error}
              </div>
            )}

            <div className="space-y-4">
              <div>
                <label className="block text-sm font-medium text-gray-700 dark:text-gray-300 mb-1">
                  {t("model.displayNameLabel")}
                </label>
                <input
                  type="text"
                  value={form.displayName}
                  onChange={(e) => handleChange("displayName", e.target.value)}
                  className="w-full px-3 py-2 bg-white dark:bg-gray-700 border border-gray-200 dark:border-gray-600 rounded-lg text-sm focus:outline-none focus:ring-2 focus:ring-blue-500"
                />
              </div>

              <div className="grid grid-cols-2 gap-3">
                <div>
                  <label className="block text-sm font-medium text-gray-700 dark:text-gray-300 mb-1">
                    {t("model.contextWindowLabel")}
                  </label>
                  <input
                    type="number"
                    value={form.contextWindow}
                    onChange={(e) =>
                      handleChange("contextWindow", e.target.value)
                    }
                    className="w-full px-3 py-2 bg-white dark:bg-gray-700 border border-gray-200 dark:border-gray-600 rounded-lg text-sm focus:outline-none focus:ring-2 focus:ring-blue-500"
                  />
                </div>
                <div>
                  <label className="block text-sm font-medium text-gray-700 dark:text-gray-300 mb-1">
                    {t("model.maxOutputTokensLabel")}
                  </label>
                  <input
                    type="number"
                    value={form.maxOutputTokens}
                    onChange={(e) =>
                      handleChange("maxOutputTokens", e.target.value)
                    }
                    className="w-full px-3 py-2 bg-white dark:bg-gray-700 border border-gray-200 dark:border-gray-600 rounded-lg text-sm focus:outline-none focus:ring-2 focus:ring-blue-500"
                  />
                </div>
              </div>

              <div className="grid grid-cols-2 gap-3">
                <div>
                  <label className="block text-sm font-medium text-gray-700 dark:text-gray-300 mb-1">
                    {t("model.imagePixelBudgetLabel")}
                  </label>
                  <input
                    type="number"
                    min={1}
                    value={form.imagePixelBudget}
                    onChange={(e) =>
                      handleChange("imagePixelBudget", e.target.value)
                    }
                    placeholder="4096"
                    className="w-full px-3 py-2 bg-white dark:bg-gray-700 border border-gray-200 dark:border-gray-600 rounded-lg text-sm focus:outline-none focus:ring-2 focus:ring-blue-500"
                  />
                </div>
                <div>
                  <label className="block text-sm font-medium text-gray-700 dark:text-gray-300 mb-1">
                    {t("model.imageMaxBytesLabel")}
                  </label>
                  <input
                    type="number"
                    min={1}
                    value={form.imageMaxBytes}
                    onChange={(e) =>
                      handleChange("imageMaxBytes", e.target.value)
                    }
                    placeholder="1048576"
                    className="w-full px-3 py-2 bg-white dark:bg-gray-700 border border-gray-200 dark:border-gray-600 rounded-lg text-sm focus:outline-none focus:ring-2 focus:ring-blue-500"
                  />
                </div>
              </div>
              <p className="text-[11px] text-gray-400 dark:text-gray-500 -mt-2">
                {t("model.imageLimitsHint")}
              </p>

              <div>
                <label className="block text-sm font-medium text-gray-700 dark:text-gray-300 mb-2">
                  {t("model.pricingLabel")}
                </label>
                <div className="grid grid-cols-2 gap-3">
                  <div>
                    <label className="block text-xs text-gray-500 dark:text-gray-400 mb-1">
                      {t("model.inputPriceLabel")}
                    </label>
                    <input
                      type="text"
                      value={form.inputPrice}
                      onChange={(e) =>
                        handleChange("inputPrice", e.target.value)
                      }
                      placeholder={t("model.pricePlaceholder3")}
                      className="w-full px-3 py-2 bg-white dark:bg-gray-700 border border-gray-200 dark:border-gray-600 rounded-lg text-sm focus:outline-none focus:ring-2 focus:ring-blue-500"
                    />
                  </div>
                  <div>
                    <label className="block text-xs text-gray-500 dark:text-gray-400 mb-1">
                      {t("model.outputPriceLabel")}
                    </label>
                    <input
                      type="text"
                      value={form.outputPrice}
                      onChange={(e) =>
                        handleChange("outputPrice", e.target.value)
                      }
                      placeholder={t("model.pricePlaceholder15")}
                      className="w-full px-3 py-2 bg-white dark:bg-gray-700 border border-gray-200 dark:border-gray-600 rounded-lg text-sm focus:outline-none focus:ring-2 focus:ring-blue-500"
                    />
                  </div>
                  <div>
                    <label className="block text-xs text-gray-500 dark:text-gray-400 mb-1">
                      {t("model.cacheReadPriceLabel")}
                    </label>
                    <input
                      type="text"
                      value={form.cacheReadPrice}
                      onChange={(e) =>
                        handleChange("cacheReadPrice", e.target.value)
                      }
                      placeholder={t("model.pricePlaceholder03")}
                      className="w-full px-3 py-2 bg-white dark:bg-gray-700 border border-gray-200 dark:border-gray-600 rounded-lg text-sm focus:outline-none focus:ring-2 focus:ring-blue-500"
                    />
                  </div>
                  <div>
                    <label className="block text-xs text-gray-500 dark:text-gray-400 mb-1">
                      {t("model.cacheWritePriceLabel")}
                    </label>
                    <input
                      type="text"
                      value={form.cacheWritePrice}
                      onChange={(e) =>
                        handleChange("cacheWritePrice", e.target.value)
                      }
                      placeholder={t("model.pricePlaceholder375")}
                      className="w-full px-3 py-2 bg-white dark:bg-gray-700 border border-gray-200 dark:border-gray-600 rounded-lg text-sm focus:outline-none focus:ring-2 focus:ring-blue-500"
                    />
                  </div>
                </div>
              </div>

              <div>
                <label className="block text-sm font-medium text-gray-700 dark:text-gray-300 mb-2">
                  {t("model.capabilities")}
                </label>
                <div className="space-y-3">
                  {capabilitiesLoadFailed && (
                    <div className="text-xs text-red-500 dark:text-red-400">
                      {t("common.capabilityLoadFailed")}
                    </div>
                  )}
                  {Object.entries(capabilitiesByCategory)
                    .filter(([, caps]) => caps.length > 0)
                    .map(([category, caps]) => (
                      <div key={category}>
                        <div className="text-xs text-gray-500 dark:text-gray-400 mb-1">
                          {getCategoryName(category)}
                        </div>
                        <div className="flex flex-wrap gap-2">
                          {caps.map((cap) => (
                            <label
                              key={cap.key}
                              className={`flex items-center gap-1.5 px-2 py-1 rounded text-xs cursor-pointer transition-colors ${
                                form.capabilities.includes(cap.key)
                                  ? "bg-blue-100 dark:bg-blue-900/30 text-blue-700 dark:text-blue-400 border border-blue-200 dark:border-blue-800"
                                  : "bg-gray-50 dark:bg-gray-700 text-gray-600 dark:text-gray-300 hover:bg-gray-100 dark:hover:bg-gray-600"
                              }`}
                            >
                              <input
                                type="checkbox"
                                checked={form.capabilities.includes(cap.key)}
                                onChange={() => toggleCapability(cap.key)}
                                className="rounded"
                              />
                              {capabilityService.getDisplayName(cap)}
                            </label>
                          ))}
                        </div>
                      </div>
                    ))}
                </div>
              </div>
            </div>

            <div className="flex justify-between mt-6">
              <button
                onClick={handleReset}
                disabled={saving || !hasImageOverride}
                className="px-3 py-2 text-xs bg-gray-100 dark:bg-gray-700 hover:bg-gray-200 dark:hover:bg-gray-600 text-gray-600 dark:text-gray-300 rounded-lg transition-colors disabled:opacity-50"
              >
                {t("model.clearImageOverride")}
              </button>
              <div className="flex gap-2">
                <button
                  onClick={onClose}
                  className="px-4 py-2 text-sm bg-gray-100 dark:bg-gray-700 hover:bg-gray-200 dark:hover:bg-gray-600 text-gray-700 dark:text-gray-300 rounded-lg transition-colors"
                >
                  {t("common.cancel")}
                </button>
                <button
                  onClick={handleSave}
                  disabled={saving}
                  className="px-4 py-2 text-sm bg-blue-600 hover:bg-blue-700 disabled:bg-blue-400 text-white rounded-lg transition-colors"
                >
                  {saving ? t("model.saving") : t("common.save")}
                </button>
              </div>
            </div>
          </>
        )}
      </div>
    </div>
  );
}

export default ModelMetaEditor;
