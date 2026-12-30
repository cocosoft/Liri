import { useState, useEffect, useCallback } from "react";
import { useTranslation } from "react-i18next";
import { voiceService } from "@/services/voiceService";
import TTSProviderConfig from "./TTSProviderConfig";

/**
 * TTSProviderSection — TTS Provider 配置区组件
 *
 * 展示各 Provider 状态（含健康指示器、supportedFormats）、
 * 支持点击展开内联配置表单（TTSProviderConfig）。
 *
 * 初始化时调用 GET /v1/tts/providers 获取列表。
 */

/** Provider 详情类型 */
interface ProviderDetail {
  name: string;
  supportedFormats: string[];
  config?: Record<string, unknown>;
}

/** 健康状态指示器颜色 */
function HealthDot({ status }: { status: "ok" | "degraded" | "unknown" }) {
  const { t } = useTranslation();
  const colorMap: Record<string, string> = {
    ok: "bg-green-500",
    degraded: "bg-yellow-500",
    unknown: "bg-gray-400",
  };

  return (
    <span
      className={`inline-block w-2 h-2 rounded-full ${colorMap[status]} mr-1.5`}
      title={t("tts.healthStatus", { status })}
    />
  );
}

/**
 * Provider 配置区
 */
export function TTSProviderSection() {
  const { t } = useTranslation();
  const [providers, setProviders] = useState<ProviderDetail[]>([]);
  const [health, setHealth] = useState<
    Record<string, "ok" | "degraded" | "unknown">
  >({});
  const [expanded, setExpanded] = useState<Record<string, boolean>>({});
  const [saving, setSaving] = useState<Record<string, boolean>>({});
  const [error, setError] = useState<string | null>(null);

  /** 加载 Provider 列表与真实健康状态 */
  const loadProviders = useCallback(async () => {
    try {
      const [list, healthInfo] = await Promise.all([
        voiceService.getTTSProvidersDetail(),
        voiceService.getTTSHealth().catch(() => null),
      ]);
      setProviders(list);
      if (healthInfo?.providerDetails) {
        const next: Record<string, "ok" | "degraded" | "unknown"> = {};
        for (const detail of healthInfo.providerDetails) {
          next[detail.name] =
            detail.available === false
              ? "degraded"
              : detail.available === true
                ? "ok"
                : "unknown";
        }
        setHealth(next);
      }
      setError(null);
    } catch {
      // 降级：若 detail 端点不可用，尝试用基础端点
      try {
        const basic = await voiceService.getTTSProviders();
        setProviders(basic.map((name) => ({ name, supportedFormats: [] })));
        setHealth({});
        setError(null);
      } catch {
        setError(t("tts.loadProvidersFailed"));
      }
    }
  }, [t]);

  /** 初始化加载 + 页面可见时每 60s 轮询（§5.6 健康检测） */
  useEffect(() => {
    loadProviders();

    let interval: ReturnType<typeof setInterval> | null = null;

    // issue #2203：定时器去重 + 隐藏页面不启动轮询
    const startPolling = () => {
      if (interval !== null) return;
      interval = setInterval(loadProviders, 60_000);
    };
    const stopPolling = () => {
      if (interval === null) return;
      clearInterval(interval);
      interval = null;
    };

    // 页面可见时启动轮询，不可见时暂停以减少不必要的后端请求
    const onVisibilityChange = () => {
      if (document.visibilityState === "visible") {
        startPolling();
      } else {
        stopPolling();
      }
    };

    document.addEventListener("visibilitychange", onVisibilityChange);
    if (document.visibilityState !== "hidden") {
      startPolling();
    }

    return () => {
      stopPolling();
      document.removeEventListener("visibilitychange", onVisibilityChange);
    };
  }, [loadProviders]);

  /** 切换展开/折叠 */
  const toggleExpand = (name: string): void => {
    setExpanded((prev) => ({ ...prev, [name]: !prev[name] }));
  };

  /** 保存 Provider 配置 */
  const handleSaveConfig = async (
    providerName: string,
    config: Record<string, unknown>,
  ): Promise<void> => {
    setSaving((prev) => ({ ...prev, [providerName]: true }));
    setError(null);

    try {
      await voiceService.saveProviderConfig(providerName, config);
    } catch {
      setError(t("tts.saveProviderConfigFailed", { name: providerName }));
    } finally {
      setSaving((prev) => ({ ...prev, [providerName]: false }));
    }
  };

  if (providers.length === 0) {
    return (
      <section className="bg-white dark:bg-gray-800 rounded-lg shadow-sm p-4 mb-6">
        <h3 className="text-lg font-semibold text-gray-900 dark:text-gray-100 mb-3">
          {t("tts.providerConfigTitle")}
        </h3>
        <p className="text-sm text-gray-400">{t("tts.noProviders")}</p>
      </section>
    );
  }

  return (
    <section className="bg-white dark:bg-gray-800 rounded-lg shadow-sm p-4 mb-6">
      <h3 className="text-lg font-semibold text-gray-900 dark:text-gray-100 mb-3">
        {t("tts.providerConfigTitle")}
      </h3>

      {error && (
        <div className="mb-3 p-2 bg-red-50 dark:bg-red-900/20 text-red-700 dark:text-red-300 rounded text-sm">
          {error}
        </div>
      )}

      <div className="space-y-2">
        {providers.map((provider) => (
          <div
            key={provider.name}
            className="bg-gray-50 dark:bg-gray-700/50 rounded overflow-hidden"
          >
            {/* Provider 标题行 */}
            <button
              onClick={() => toggleExpand(provider.name)}
              className="w-full flex items-center justify-between p-3 hover:bg-gray-100 dark:hover:bg-gray-700/80 transition-colors"
            >
              <div className="flex items-center gap-2">
                <HealthDot status={health[provider.name] ?? "unknown"} />
                <span className="text-sm font-medium text-gray-800 dark:text-gray-200">
                  {provider.name}
                </span>
              </div>
              <div className="flex items-center gap-2">
                {provider.supportedFormats &&
                  provider.supportedFormats.length > 0 && (
                    <span className="text-xs text-gray-400">
                      {provider.supportedFormats.join(", ")}
                    </span>
                  )}
                <span className="text-xs text-gray-400">
                  {expanded[provider.name]
                    ? t("tts.collapse")
                    : t("tts.expand")}
                </span>
              </div>
            </button>

            {/* 展开配置表单 */}
            {expanded[provider.name] && (
              <div className="px-3 pb-3">
                <TTSProviderConfig
                  providerName={provider.name}
                  initialConfig={provider.config}
                  onSave={(config) => handleSaveConfig(provider.name, config)}
                  saving={saving[provider.name]}
                />
              </div>
            )}
          </div>
        ))}
      </div>
    </section>
  );
}
