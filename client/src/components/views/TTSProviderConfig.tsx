import { useEffect, useRef, useState } from "react";
import { useTranslation } from "react-i18next";

/**
 * TTSProviderConfig — Provider 展开配置表单组件
 *
 * 根据 Provider 类型 switch/case 条件渲染不同配置项：
 *   - OpenAI：apiKey、model
 *   - Edge：voice、rate、pitch
 *   - Piper：defaultVoice、defaultSpeed、timeoutMs
 *   - Command：零配置提示
 */

/** Provider 配置字段 */
interface ProviderConfig {
  [key: string]: string;
}

/** TTSProviderConfig 组件 Props */
interface TTSProviderConfigProps {
  /** Provider 名称 */
  providerName: string;
  /** 初始配置值（可选，来自后端持久化配置，值为字符串或数字） */
  initialConfig?: Record<string, unknown>;
  /** 保存配置回调 */
  onSave: (config: Record<string, unknown>) => void;
  /** 是否为保存中状态 */
  saving?: boolean;
}

/**
 * Provider 展开配置表单
 *
 * @param providerName - Provider 名称，用于 switch/case 决定渲染内容
 * @param initialConfig - 初始配置值
 * @param onSave - 保存配置回调
 * @param saving - 是否保存中
 */
function TTSProviderConfig({
  providerName,
  initialConfig = {},
  onSave,
  saving = false,
}: TTSProviderConfigProps) {
  const { t } = useTranslation();
  const toFormConfig = (source?: Record<string, unknown>): ProviderConfig => {
    const formConfig: ProviderConfig = {};
    for (const [key, value] of Object.entries(source ?? {})) {
      if (typeof value === "string" || typeof value === "number") {
        formConfig[key] = String(value);
      }
    }
    return formConfig;
  };
  const [config, setConfig] = useState<ProviderConfig>(() =>
    toFormConfig(initialConfig),
  );
  const lastSyncedConfigRef = useRef(
    JSON.stringify(toFormConfig(initialConfig)),
  );

  // issue #2201：轮询带来新的 initialConfig 时同步表单，避免保存旧配置覆盖新值
  useEffect(() => {
    const next = toFormConfig(initialConfig);
    const key = JSON.stringify(next);
    if (key === lastSyncedConfigRef.current) return;
    lastSyncedConfigRef.current = key;
    setConfig(next);
  }, [initialConfig]);

  const handleChange = (field: string, value: string): void => {
    setConfig((prev) => ({ ...prev, [field]: value }));
  };

  const handleSave = (): void => {
    const normalized: Record<string, unknown> = { ...config };
    const name = providerName.toLowerCase().replace(/tts$/, "");
    if (name === "piper") {
      if (
        typeof config.defaultSpeed === "string" &&
        config.defaultSpeed.trim()
      ) {
        normalized.defaultSpeed = Number(config.defaultSpeed);
      }
      if (typeof config.timeoutMs === "string" && config.timeoutMs.trim()) {
        normalized.timeoutMs = Number(config.timeoutMs);
      }
    }
    onSave(normalized);
  };

  switch (providerName.toLowerCase()) {
    case "openaitts":
    case "openai": {
      return (
        <div className="space-y-3 p-3 bg-gray-50 dark:bg-gray-700/30 rounded">
          <div>
            <label className="block text-xs font-medium text-gray-600 dark:text-gray-400 mb-1">
              API Key
            </label>
            <input
              type="password"
              value={config.apiKey || ""}
              onChange={(e) => handleChange("apiKey", e.target.value)}
              placeholder="sk-..."
              className="w-full rounded border border-gray-300 dark:border-gray-600 bg-white dark:bg-gray-700 px-3 py-1.5 text-sm"
            />
          </div>
          <div>
            <label className="block text-xs font-medium text-gray-600 dark:text-gray-400 mb-1">
              {t("tts.model")}
            </label>
            <input
              type="text"
              value={config.model || "tts-1"}
              onChange={(e) => handleChange("model", e.target.value)}
              placeholder="tts-1"
              className="w-full rounded border border-gray-300 dark:border-gray-600 bg-white dark:bg-gray-700 px-3 py-1.5 text-sm"
            />
          </div>
          <div>
            <label className="block text-xs font-medium text-gray-600 dark:text-gray-400 mb-1">
              {t("tts.audioFormat")}
            </label>
            <input
              type="text"
              value={config.format || ""}
              onChange={(e) => handleChange("format", e.target.value)}
              placeholder="mp3"
              className="w-full rounded border border-gray-300 dark:border-gray-600 bg-white dark:bg-gray-700 px-3 py-1.5 text-sm"
            />
          </div>
          <button
            onClick={handleSave}
            disabled={saving}
            className="px-3 py-1.5 bg-blue-600 text-white rounded text-xs hover:bg-blue-700 disabled:opacity-50"
          >
            {saving ? t("tts.saving") : t("tts.saveConfig")}
          </button>
        </div>
      );
    }

    case "edgetts":
    case "edge": {
      return (
        <div className="space-y-3 p-3 bg-gray-50 dark:bg-gray-700/30 rounded">
          <div>
            <label className="block text-xs font-medium text-gray-600 dark:text-gray-400 mb-1">
              {t("tts.voice")}
            </label>
            <input
              type="text"
              value={config.voice || ""}
              onChange={(e) => handleChange("voice", e.target.value)}
              placeholder="zh-CN-XiaoxiaoNeural"
              className="w-full rounded border border-gray-300 dark:border-gray-600 bg-white dark:bg-gray-700 px-3 py-1.5 text-sm"
            />
          </div>
          <div>
            <label className="block text-xs font-medium text-gray-600 dark:text-gray-400 mb-1">
              {t("tts.rate")}
            </label>
            <input
              type="text"
              value={config.rate || ""}
              onChange={(e) => handleChange("rate", e.target.value)}
              placeholder="+0%"
              className="w-full rounded border border-gray-300 dark:border-gray-600 bg-white dark:bg-gray-700 px-3 py-1.5 text-sm"
            />
          </div>
          <div>
            <label className="block text-xs font-medium text-gray-600 dark:text-gray-400 mb-1">
              {t("tts.pitch")}
            </label>
            <input
              type="text"
              value={config.pitch || ""}
              onChange={(e) => handleChange("pitch", e.target.value)}
              placeholder="+0Hz"
              className="w-full rounded border border-gray-300 dark:border-gray-600 bg-white dark:bg-gray-700 px-3 py-1.5 text-sm"
            />
          </div>
          <button
            onClick={handleSave}
            disabled={saving}
            className="px-3 py-1.5 bg-blue-600 text-white rounded text-xs hover:bg-blue-700 disabled:opacity-50"
          >
            {saving ? t("tts.saving") : t("tts.saveConfig")}
          </button>
        </div>
      );
    }

    case "pipertts":
    case "piper": {
      return (
        <div className="space-y-3 p-3 bg-gray-50 dark:bg-gray-700/30 rounded">
          <div>
            <label className="block text-xs font-medium text-gray-600 dark:text-gray-400 mb-1">
              {t("tts.defaultVoice")}
            </label>
            <input
              type="text"
              value={config.defaultVoice || ""}
              onChange={(e) => handleChange("defaultVoice", e.target.value)}
              placeholder="en_US-lessac-medium"
              className="w-full rounded border border-gray-300 dark:border-gray-600 bg-white dark:bg-gray-700 px-3 py-1.5 text-sm"
            />
          </div>
          <div>
            <label className="block text-xs font-medium text-gray-600 dark:text-gray-400 mb-1">
              {t("tts.defaultSpeed")}
            </label>
            <input
              type="number"
              min="0.5"
              max="2"
              step="0.1"
              value={config.defaultSpeed || "1"}
              onChange={(e) => handleChange("defaultSpeed", e.target.value)}
              className="w-full rounded border border-gray-300 dark:border-gray-600 bg-white dark:bg-gray-700 px-3 py-1.5 text-sm"
            />
          </div>
          <div>
            <label className="block text-xs font-medium text-gray-600 dark:text-gray-400 mb-1">
              {t("tts.timeoutMs")}
            </label>
            <input
              type="number"
              min="1000"
              step="1000"
              value={config.timeoutMs || "30000"}
              onChange={(e) => handleChange("timeoutMs", e.target.value)}
              className="w-full rounded border border-gray-300 dark:border-gray-600 bg-white dark:bg-gray-700 px-3 py-1.5 text-sm"
            />
          </div>
          <button
            onClick={handleSave}
            disabled={saving}
            className="px-3 py-1.5 bg-blue-600 text-white rounded text-xs hover:bg-blue-700 disabled:opacity-50"
          >
            {saving ? t("tts.saving") : t("tts.saveConfig")}
          </button>
        </div>
      );
    }

    case "commandtts":
    case "command":
    default: {
      // Command 等零配置 Provider，或未知 Provider
      return (
        <div className="p-3 bg-gray-50 dark:bg-gray-700/30 rounded text-sm text-gray-500 dark:text-gray-400">
          {t("tts.noExtraConfig")}
        </div>
      );
    }
  }
}

export default TTSProviderConfig;
