/**
 * Provider 编辑/新增弹窗组件
 * 从 ModelPage 提取的独立组件
 */

import { useCallback, useState } from "react";
import { useTranslation } from "react-i18next";
import type { ProviderFormData, ProviderInfo } from "../../types";
import { PROVIDER_FORM_SCHEMA } from "./ProviderFormSchema";
import SchemaFormField from "./SchemaFormField";
import { toastWarning } from "../../stores/toastStore";

interface ProviderEditorModalProps {
  /** 编辑模式传入 Provider，新增模式传 null */
  provider?: ProviderInfo | null;
  /** 初始表单数据（从预设填充） */
  initialFormData?: Partial<ProviderFormData>;
  isSaving: boolean;
  isDark: boolean;
  onSave: (data: ProviderFormData) => void;
  onClose: () => void;
}

export default function ProviderEditorModal({
  provider,
  initialFormData,
  isSaving,
  isDark,
  onSave,
  onClose,
}: ProviderEditorModalProps) {
  const { t } = useTranslation();
  const [formData, setFormData] = useState<ProviderFormData>(() => ({
    name: provider?.name ?? initialFormData?.name ?? "",
    providerType:
      provider?.providerType ?? initialFormData?.providerType ?? "custom",
    baseUrl: provider?.baseUrl ?? initialFormData?.baseUrl ?? "",
    // P0 凭据迁移：不回填旧 key（write-only），编辑时留空=保留现有
    apiKey: initialFormData?.apiKey ?? "",
    modelsUrl: provider?.modelsUrl ?? initialFormData?.modelsUrl ?? "",
    notes: provider?.notes ?? initialFormData?.notes ?? "",
    requiresAuth:
      provider?.requiresAuth ?? initialFormData?.requiresAuth ?? true,
    icon: provider?.icon ?? initialFormData?.icon,
    iconColor: provider?.iconColor ?? initialFormData?.iconColor,
    category: provider?.category ?? initialFormData?.category,
  }));
  /** P0 凭据迁移：编辑模式显式清除已配置凭据 */
  const [clearApiKey, setClearApiKey] = useState(false);
  /** issue #557：headers 为 write-only；编辑时空=保留原值，显式清除或填写 JSON 才变更 */
  const [headersText, setHeadersText] = useState(() =>
    initialFormData?.headers
      ? JSON.stringify(initialFormData.headers, null, 2)
      : "",
  );
  const [clearHeaders, setClearHeaders] = useState(false);

  const handleFieldChange = useCallback(
    (field: keyof ProviderFormData | "headers", value: string | boolean) => {
      if (field === "headers") {
        setClearHeaders(false);
        setHeadersText(typeof value === "string" ? value : "");
        return;
      }
      if (field === "apiKey") {
        // 用户重新输入 key 时取消"清除"意图
        setClearApiKey(false);
      }
      setFormData((prev) => ({ ...prev, [field]: value }));
    },
    [],
  );

  const handleSave = useCallback(() => {
    if (!formData.name.trim()) {
      toastWarning(t("model.providerNameRequired"));
      return;
    }
    if (!formData.baseUrl.trim()) {
      toastWarning(t("model.providerBaseUrlRequired"));
      return;
    }
    let headers: Record<string, string> | undefined;
    if (headersText.trim()) {
      try {
        const parsed: unknown = JSON.parse(headersText);
        if (
          !parsed ||
          typeof parsed !== "object" ||
          Array.isArray(parsed) ||
          !Object.values(parsed).every((v) => typeof v === "string")
        ) {
          throw new Error("invalid headers");
        }
        headers = parsed as Record<string, string>;
      } catch {
        toastWarning(t("model.providerHeadersInvalid"));
        return;
      }
    } else if (clearHeaders) {
      headers = {};
    }
    onSave({
      ...formData,
      apiKey: clearApiKey ? null : formData.apiKey,
      ...(headers !== undefined ? { headers } : {}),
    });
  }, [formData, onSave, clearApiKey, clearHeaders, headersText, t]);

  return (
    <div
      className="fixed inset-0 z-50 flex items-center justify-center bg-black/40"
      onClick={onClose}
    >
      <div
        className="bg-white dark:bg-gray-800 rounded-xl shadow-xl w-full max-w-lg mx-4 p-6 max-h-[90vh] overflow-y-auto"
        onClick={(e) => e.stopPropagation()}
      >
        <h3 className="text-lg font-semibold text-gray-900 dark:text-gray-100 mb-4">
          {provider ? t("model.editProvider") : t("model.addProvider")}
        </h3>

        <div className="space-y-3">
          {/* D10：schema 驱动渲染，字段定义见 PROVIDER_FORM_SCHEMA */}
          {PROVIDER_FORM_SCHEMA.filter((field) => !field.advanced).map(
            (field) => (
              <SchemaFormField
                key={field.key}
                field={field}
                value={
                  field.key === "headers"
                    ? headersText
                    : (formData[field.key as keyof ProviderFormData] as
                        string | boolean | undefined)
                }
                isDark={isDark}
                onChange={(v) => handleFieldChange(field.key, v)}
                credential={
                  field.credentialControl
                    ? {
                        hasKey: !!provider?.hasKey,
                        clearApiKey,
                        onToggleClear: () => {
                          setClearApiKey(true);
                          setFormData((prev) => ({ ...prev, apiKey: "" }));
                        },
                      }
                    : undefined
                }
              />
            ),
          )}
          <details className="rounded border border-gray-200 dark:border-gray-700 p-2">
            <summary className="cursor-pointer text-xs font-medium text-gray-600 dark:text-gray-300">
              {t("model.providerAdvanced")}
            </summary>
            <div className="space-y-3 mt-3">
              {PROVIDER_FORM_SCHEMA.filter((field) => field.advanced).map(
                (field) => (
                  <div key={field.key}>
                    <SchemaFormField
                      field={field}
                      value={
                        field.key === "headers"
                          ? headersText
                          : (formData[field.key as keyof ProviderFormData] as
                              string | boolean | undefined)
                      }
                      isDark={isDark}
                      onChange={(v) => handleFieldChange(field.key, v)}
                    />
                    {field.key === "headers" && provider?.hasHeaders && (
                      <div className="mt-1 flex items-center gap-2 text-[11px] text-gray-500">
                        <span>
                          {t("model.providerHeadersConfigured", {
                            keys: (provider.headerKeys ?? []).join(", "),
                          })}
                        </span>
                        <button
                          type="button"
                          onClick={() => {
                            setClearHeaders(true);
                            setHeadersText("");
                          }}
                          className="underline text-red-500"
                        >
                          {t("model.providerHeadersClear")}
                        </button>
                      </div>
                    )}
                  </div>
                ),
              )}
            </div>
          </details>
        </div>

        <div className="flex gap-2 mt-5">
          <button
            onClick={handleSave}
            disabled={isSaving}
            className="flex-1 px-4 py-2 bg-blue-600 hover:bg-blue-700 text-white rounded-lg text-sm disabled:opacity-50"
          >
            {isSaving ? t("model.saving") : t("common.save")}
          </button>
          <button
            onClick={onClose}
            className="flex-1 px-4 py-2 bg-gray-100 dark:bg-gray-700 hover:bg-gray-200 dark:hover:bg-gray-600 text-gray-700 dark:text-gray-300 rounded-lg text-sm"
          >
            {t("common.cancel")}
          </button>
        </div>
      </div>
    </div>
  );
}
