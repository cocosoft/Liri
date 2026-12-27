import { useEffect, useCallback, useState } from "react";
import { useTranslation } from "react-i18next";
import { useConfigStore } from "../../stores/configStore";
import { usePluginStore } from "../../stores/pluginStore";
import { useToastStore } from "../../stores/toastStore";
import type {
  MarketplacePlugin,
  PluginCapabilityState,
  PluginConfigView,
} from "../../services/pluginMarketplaceService";
import {
  buildCapabilityOptions,
  toggleCapabilityGrant,
} from "../../utils/pluginCapabilityOptions";
import {
  buildPluginConfigPatch,
  initialPluginConfigDraft,
  type PluginConfigDraft,
} from "../../utils/pluginConfigForm";
import { safeExternalHttpUrl } from "../../utils/externalUrl";
import ConfirmDialog from "../common/ConfirmDialog";

/**
 * 能力勾选面板（T25-08 P2）。
 *
 * 只负责渲染与回调：可勾选性/顺序/去重全在 `utils/pluginCapabilityOptions`（有单测）。
 * `unimplemented` 的能力展示为禁用项 —— 授权了也没有提供面，后端也会 400。
 */
function PluginCapabilityPanel({
  isDark,
  state,
  loading,
  onSave,
}: {
  isDark: boolean;
  state: PluginCapabilityState | undefined;
  loading: boolean;
  onSave: (granted: string[]) => Promise<boolean>;
}) {
  const { t } = useTranslation();
  const [error, setError] = useState<string | null>(null);

  const handleToggle = async (granted: string[]) => {
    setError(null);
    const ok = await onSave(granted);
    if (!ok) setError(t("pluginMarket.capabilitySaveFailed"));
  };

  return (
    <div
      className={`mt-2 p-2.5 rounded-md text-xs ${
        isDark
          ? "bg-gray-900/60 border border-gray-700"
          : "bg-gray-50 border border-gray-200"
      }`}
    >
      {!state ? (
        <span className="text-gray-500 dark:text-gray-400">
          {t("pluginMarket.capabilitiesLoading")}
        </span>
      ) : (
        <>
          {buildCapabilityOptions(state).map((option) => (
            <label key={option.name} className="flex items-center gap-2 py-0.5">
              <input
                type="checkbox"
                checked={option.checked}
                disabled={!option.selectable || loading}
                onChange={(event) =>
                  void handleToggle(
                    toggleCapabilityGrant(
                      state.granted,
                      option.name,
                      event.target.checked,
                      state.available,
                    ),
                  )
                }
              />
              <span className="text-gray-700 dark:text-gray-300">
                {option.name}
              </span>
              {!option.selectable && (
                <span className="text-gray-400 dark:text-gray-500">
                  {t("pluginMarket.capabilityUnimplemented")}
                </span>
              )}
            </label>
          ))}
          {error && (
            <p className="mt-1 text-red-600 dark:text-red-400">{error}</p>
          )}
          {!state.enforced && (
            <p className="mt-1 text-gray-400 dark:text-gray-500">
              {t("pluginMarket.capabilityNotEnforcedHint")}
            </p>
          )}
        </>
      )}
    </div>
  );
}

/**
 * 配置项编辑面板（#129）：按后端 PluginConfigView.items 的 type 渲染，
 * 草稿转换与校验复用 `utils/pluginConfigForm`（有单测）。
 */
function PluginConfigPanel({
  isDark,
  state,
  loading,
  saving,
  onSave,
}: {
  isDark: boolean;
  state: PluginConfigView | undefined;
  loading: boolean;
  saving: boolean;
  onSave: (values: Record<string, unknown>) => Promise<boolean>;
}) {
  const { t } = useTranslation();
  const [draft, setDraft] = useState<PluginConfigDraft>({});
  const [errors, setErrors] = useState<string[]>([]);

  useEffect(() => {
    if (state) {
      setDraft(initialPluginConfigDraft(state));
      setErrors([]);
    }
  }, [state]);

  const handleSave = useCallback(async () => {
    if (!state) return;
    const built = buildPluginConfigPatch(state.items, draft);
    if (!built.ok) {
      setErrors(built.errors);
      return;
    }
    setErrors([]);
    const ok = await onSave(built.values);
    if (!ok) setErrors([t("pluginMarket.configSaveFailed")]);
  }, [state, draft, onSave, t]);

  const inputClass = `w-full px-2 py-1 text-sm rounded border outline-none ${
    isDark
      ? "bg-gray-800 border-gray-600 text-gray-100"
      : "bg-white border-gray-300 text-gray-900"
  }`;

  return (
    <div
      className={`mt-2 p-2.5 rounded-md text-xs space-y-2 ${
        isDark
          ? "bg-gray-900/60 border border-gray-700"
          : "bg-gray-50 border border-gray-200"
      }`}
    >
      {loading && !state ? (
        <span className="text-gray-500 dark:text-gray-400">
          {t("pluginMarket.configLoading")}
        </span>
      ) : !state || state.items.length === 0 ? (
        <span className="text-gray-500 dark:text-gray-400">
          {t("pluginMarket.noConfigItems")}
        </span>
      ) : (
        <>
          {state.items.map((item) => {
            const value = draft[item.key] ?? "";
            return (
              <div key={item.key} className="space-y-1">
                <label
                  htmlFor={`plugin-config-${state.pluginId}-${item.key}`}
                  className="block font-medium text-gray-700 dark:text-gray-300"
                >
                  {item.label}
                  {item.required && (
                    <span className="ml-0.5 text-red-500">*</span>
                  )}
                </label>
                {item.description && (
                  <p className="text-[11px] text-gray-400 dark:text-gray-500">
                    {item.description}
                  </p>
                )}
                {item.type === "boolean" ? (
                  <input
                    id={`plugin-config-${state.pluginId}-${item.key}`}
                    type="checkbox"
                    checked={value === "true"}
                    disabled={saving}
                    onChange={(event) =>
                      setDraft((prev) => ({
                        ...prev,
                        [item.key]: event.target.checked ? "true" : "false",
                      }))
                    }
                  />
                ) : item.type === "select" && item.options?.length ? (
                  <select
                    id={`plugin-config-${state.pluginId}-${item.key}`}
                    value={value}
                    disabled={saving}
                    onChange={(event) =>
                      setDraft((prev) => ({
                        ...prev,
                        [item.key]: event.target.value,
                      }))
                    }
                    className={inputClass}
                  >
                    {item.options.map((option) => (
                      <option key={option.value} value={option.value}>
                        {option.label}
                      </option>
                    ))}
                  </select>
                ) : item.type === "array" || item.type === "object" ? (
                  <textarea
                    id={`plugin-config-${state.pluginId}-${item.key}`}
                    value={value}
                    rows={3}
                    disabled={saving}
                    onChange={(event) =>
                      setDraft((prev) => ({
                        ...prev,
                        [item.key]: event.target.value,
                      }))
                    }
                    className={`${inputClass} font-mono resize-y`}
                  />
                ) : (
                  <input
                    id={`plugin-config-${state.pluginId}-${item.key}`}
                    type={item.type === "number" ? "number" : "text"}
                    value={value}
                    disabled={saving}
                    onChange={(event) =>
                      setDraft((prev) => ({
                        ...prev,
                        [item.key]: event.target.value,
                      }))
                    }
                    className={inputClass}
                  />
                )}
              </div>
            );
          })}
          {errors.length > 0 && (
            <div className="text-red-600 dark:text-red-400 space-y-0.5">
              {errors.map((error) => (
                <div key={error}>{error}</div>
              ))}
            </div>
          )}
          <div className="flex justify-end">
            <button
              onClick={() => void handleSave()}
              disabled={saving}
              className="px-2.5 py-1 rounded bg-blue-600 hover:bg-blue-700 text-white disabled:opacity-50"
            >
              {saving ? t("common.loading") : t("pluginMarket.saveConfig")}
            </button>
          </div>
        </>
      )}
    </div>
  );
}

/**
 * PluginMarketPage — Liri 应用插件市场页面
 * 浏览/搜索市场插件，管理已安装插件（安装/卸载/详情）
 * 2026-08-06 新增（J-13）：服务对象为 Liri 应用插件，与 MCP 市场页面（MCPMarketPage）不同
 */
function PluginMarketPage() {
  const { t } = useTranslation();
  const { config } = useConfigStore();
  const isDark = config.theme === "dark";

  const {
    searchResults,
    total,
    installedPlugins,
    pendingPlugins,
    isLoading,
    operatingId,
    error,
    selectedPlugin,
    showDetail,
    confirmUninstallId,
    query,
    searchMarket,
    loadInstalled,
    loadPending,
    install,
    uninstall,
    getPluginDetail,
    capabilityStates,
    capabilityLoadingId,
    loadCapabilities,
    saveCapabilities,
    configStates,
    configLoadingId,
    configSavingId,
    loadConfig,
    saveConfig,
    setQuery,
    page,
    pageSize,
    setPage,
    clearError,
    closeDetail,
    promptUninstall,
    cancelUninstall,
    isInstalled,
    selectedPluginVersions,
  } = usePluginStore();
  const { addToast } = useToastStore();

  /** 能力面板展开状态（按插件 id；首次展开时拉取能力状态） */
  const [capabilityOpen, setCapabilityOpen] = useState<Record<string, boolean>>(
    {},
  );
  const toggleCapabilityPanel = useCallback(
    (pluginId: string) => {
      const next = !capabilityOpen[pluginId];
      setCapabilityOpen({ ...capabilityOpen, [pluginId]: next });
      // 展开且还没缓存 ⇒ 拉一次（不在 setState 的 updater 里做副作用，避免 StrictMode 双调用）
      if (next && !capabilityStates[pluginId]) void loadCapabilities(pluginId);
    },
    [capabilityOpen, capabilityStates, loadCapabilities],
  );

  /** 配置面板展开状态（按插件 id；首次展开时拉取配置视图） */
  const [configOpen, setConfigOpen] = useState<Record<string, boolean>>({});
  const toggleConfigPanel = useCallback(
    (pluginId: string) => {
      const next = !configOpen[pluginId];
      setConfigOpen({ ...configOpen, [pluginId]: next });
      if (next && !configStates[pluginId]) void loadConfig(pluginId);
    },
    [configOpen, configStates, loadConfig],
  );

  // 首次加载已安装列表 + 响应式挂起插件
  useEffect(() => {
    loadInstalled();
    loadPending();
  }, [loadInstalled, loadPending]);

  // 搜索防抖
  useEffect(() => {
    const timer = setTimeout(() => {
      searchMarket(query);
    }, 300);
    return () => clearTimeout(timer);
  }, [query, searchMarket]);

  const handleInstall = useCallback(
    async (plugin: MarketplacePlugin) => {
      try {
        const result = await install(plugin.id);
        if (!result.loaded) {
          addToast(
            "warning",
            t("pluginMarket.installedNotLoadedToast", {
              name: plugin.name,
              reason: result.loadError || t("common.unknown"),
            }),
          );
          return;
        }
        addToast(
          "success",
          t("pluginMarket.installedToast", { name: plugin.name }),
        );
      } catch {
        addToast(
          "error",
          t("pluginMarket.installFailedToast", { name: plugin.name }),
        );
      }
    },
    [install, addToast, t],
  );

  const handleUninstall = useCallback(
    async (pluginId: string) => {
      const name =
        installedPlugins.find((p) => p.id === pluginId)?.name ??
        searchResults.find((p) => p.id === pluginId)?.name ??
        pluginId;
      try {
        await uninstall(pluginId);
        addToast("success", t("pluginMarket.uninstalledToast", { name }));
      } catch {
        addToast("error", t("pluginMarket.uninstallFailedToast", { name }));
      }
    },
    [uninstall, installedPlugins, searchResults, addToast, t],
  );

  const totalPages = Math.max(1, Math.ceil(total / pageSize));
  const safePage = Math.min(page, totalPages);
  const selectedPluginRepositoryUrl = safeExternalHttpUrl(
    selectedPlugin?.repository,
  );

  return (
    <div
      className={`flex-1 overflow-y-auto ${isDark ? "bg-gray-900" : "bg-gray-50"}`}
    >
      <div className="max-w-4xl mx-auto p-6">
        {/* 页面标题 */}
        <div className="mb-4">
          <h1 className="text-2xl font-bold text-gray-900 dark:text-gray-100">
            {t("pluginMarket.title")}
          </h1>
          <p className="text-sm text-gray-500 dark:text-gray-400 mt-1">
            {t("pluginMarket.desc")}
          </p>
        </div>

        {/* 已安装插件列表 */}
        <div className="mb-6">
          <div className="flex items-center justify-between mb-3">
            <h2 className="text-lg font-semibold text-gray-800 dark:text-gray-200">
              {t("pluginMarket.installed")} ({installedPlugins.length})
            </h2>
          </div>
          {installedPlugins.length === 0 ? (
            <div
              className={`p-4 rounded-lg text-sm ${
                isDark
                  ? "bg-gray-800 text-gray-400 border border-gray-700"
                  : "bg-white text-gray-500 border border-gray-200"
              }`}
            >
              {t("pluginMarket.noInstalled")}
            </div>
          ) : (
            <div className="grid grid-cols-1 sm:grid-cols-2 gap-3">
              {installedPlugins.map((plugin) => (
                <div
                  key={plugin.id}
                  className={`p-4 rounded-lg border ${
                    isDark
                      ? "bg-gray-800 border-gray-700"
                      : "bg-white border-gray-200"
                  }`}
                >
                  <div className="flex items-start justify-between">
                    <div>
                      <div className="font-medium text-gray-900 dark:text-gray-100">
                        {plugin.name}
                      </div>
                      <div className="text-xs text-gray-500 dark:text-gray-400 mt-0.5">
                        v{plugin.version} ·{" "}
                        {plugin.author || t("pluginMarket.unknownAuthor")}
                      </div>
                    </div>
                    <span
                      className={`px-2 py-0.5 text-xs rounded-full ${
                        plugin.enabled
                          ? "bg-green-100 text-green-700 dark:bg-green-900/30 dark:text-green-400"
                          : "bg-gray-100 text-gray-600 dark:bg-gray-700 dark:text-gray-400"
                      }`}
                    >
                      {plugin.enabled
                        ? t("common.enabled")
                        : t("common.disabled")}
                    </span>
                  </div>
                  {plugin.description && (
                    <p className="mt-2 text-sm text-gray-600 dark:text-gray-400 line-clamp-2">
                      {plugin.description}
                    </p>
                  )}
                  <div className="mt-3 flex items-center gap-2">
                    <button
                      onClick={() => toggleCapabilityPanel(plugin.id)}
                      className={`text-xs px-2.5 py-1 rounded-md transition-colors ${
                        isDark
                          ? "text-gray-300 hover:bg-gray-700"
                          : "text-gray-600 hover:bg-gray-100"
                      }`}
                    >
                      {t("pluginMarket.capabilities")}
                    </button>
                    <button
                      onClick={() => toggleConfigPanel(plugin.id)}
                      className={`text-xs px-2.5 py-1 rounded-md transition-colors ${
                        isDark
                          ? "text-gray-300 hover:bg-gray-700"
                          : "text-gray-600 hover:bg-gray-100"
                      }`}
                    >
                      {t("pluginMarket.config")}
                    </button>
                    <button
                      onClick={() => promptUninstall(plugin.id)}
                      className={`text-xs px-2.5 py-1 rounded-md transition-colors ${
                        isDark
                          ? "text-red-400 hover:bg-red-900/30"
                          : "text-red-600 hover:bg-red-50"
                      }`}
                    >
                      {t("pluginMarket.uninstall")}
                    </button>
                  </div>
                  {capabilityOpen[plugin.id] && (
                    <PluginCapabilityPanel
                      isDark={isDark}
                      state={capabilityStates[plugin.id]}
                      loading={capabilityLoadingId === plugin.id}
                      onSave={(granted) => saveCapabilities(plugin.id, granted)}
                    />
                  )}
                  {configOpen[plugin.id] && (
                    <PluginConfigPanel
                      isDark={isDark}
                      state={configStates[plugin.id]}
                      loading={configLoadingId === plugin.id}
                      saving={configSavingId === plugin.id}
                      onSave={(values) => saveConfig(plugin.id, values)}
                    />
                  )}
                </div>
              ))}
            </div>
          )}
        </div>

        {/* 响应式挂起插件（inject 必需服务缺失等待中，4.4） */}
        {pendingPlugins.length > 0 && (
          <div className="mb-6">
            <div className="flex items-center justify-between mb-3">
              <h2 className="text-lg font-semibold text-amber-700 dark:text-amber-400">
                {t("pluginMarket.pendingSection", {
                  count: pendingPlugins.length,
                })}
              </h2>
              <button
                onClick={loadPending}
                className="text-xs px-2 py-1 rounded-md text-gray-500 hover:text-gray-700 dark:text-gray-400 dark:hover:text-gray-200"
              >
                {t("common.refresh")}
              </button>
            </div>
            <div className="grid grid-cols-1 sm:grid-cols-2 gap-3">
              {pendingPlugins.map((plugin) => (
                <div
                  key={plugin.pluginId}
                  className={`p-4 rounded-lg border ${
                    isDark
                      ? "bg-amber-900/10 border-amber-800"
                      : "bg-amber-50 border-amber-200"
                  }`}
                >
                  <div className="flex items-start justify-between">
                    <div>
                      <div className="font-medium text-gray-900 dark:text-gray-100">
                        {plugin.pluginName}
                        {plugin.timedOut && (
                          <span className="ml-2 text-xs px-1.5 py-0.5 rounded-full bg-red-100 text-red-700 dark:bg-red-900/30 dark:text-red-400">
                            {t("pluginMarket.timedOut")}
                          </span>
                        )}
                      </div>
                      <div className="text-xs text-gray-500 dark:text-gray-400 mt-0.5">
                        {t("pluginMarket.pendingWaitRegister")}
                      </div>
                    </div>
                    <span className="px-2 py-0.5 text-xs rounded-full bg-amber-100 text-amber-700 dark:bg-amber-900/30 dark:text-amber-400">
                      pending
                    </span>
                  </div>
                  <p className="mt-2 text-sm text-gray-600 dark:text-gray-400">
                    {t("pluginMarket.missingServices")}
                    <span className="font-mono text-xs">
                      {plugin.missing.join(", ")}
                    </span>
                  </p>
                  {plugin.timedOut && (
                    <p className="mt-1 text-xs text-red-600 dark:text-red-400">
                      {t("pluginMarket.pendingTimeoutHint")}
                    </p>
                  )}
                </div>
              ))}
            </div>
          </div>
        )}

        {/* 搜索栏 */}
        <div className="mb-4">
          <div
            className={`relative rounded-lg border ${
              isDark
                ? "bg-gray-800 border-gray-700"
                : "bg-white border-gray-300"
            }`}
          >
            <input
              type="text"
              value={query}
              onChange={(e) => setQuery(e.target.value)}
              placeholder={t("pluginMarket.searchPlaceholder")}
              className={`w-full px-4 py-2 text-sm outline-none ${
                isDark
                  ? "bg-transparent text-white placeholder-gray-400"
                  : "bg-white text-gray-900 placeholder-gray-500"
              }`}
            />
            <svg
              className="absolute right-3 top-1/2 -translate-y-1/2 w-4 h-4 text-gray-400"
              fill="none"
              viewBox="0 0 24 24"
              stroke="currentColor"
            >
              <path
                strokeLinecap="round"
                strokeLinejoin="round"
                strokeWidth={2}
                d="M21 21l-6-6m2-5a7 7 0 11-14 0 7 7 0 0114 0z"
              />
            </svg>
          </div>
        </div>

        {/* 错误提示 */}
        {error && (
          <div className="mb-4 p-3 rounded-lg bg-red-50 dark:bg-red-900/20 border border-red-200 dark:border-red-800 text-sm text-red-700 dark:text-red-400">
            {error}
            <button onClick={clearError} className="float-right">
              ✕
            </button>
          </div>
        )}

        {/* 搜索结果 */}
        {isLoading ? (
          <div className="text-center py-8 text-gray-500 dark:text-gray-400">
            {t("common.loading")}
          </div>
        ) : (
          <div className="space-y-3">
            <div className="text-sm text-gray-500 dark:text-gray-400">
              {t("pluginMarket.resultCount", { count: total })}
            </div>
            {searchResults.length === 0 && (
              <div
                className={`p-4 rounded-lg text-sm ${
                  isDark
                    ? "bg-gray-800 text-gray-400 border border-gray-700"
                    : "bg-white text-gray-500 border border-gray-200"
                }`}
              >
                {t("pluginMarket.noResults")}
              </div>
            )}
            {searchResults.map((plugin) => {
              const installed = isInstalled(plugin.id);
              return (
                <div
                  key={plugin.id}
                  className={`p-4 rounded-lg border ${
                    isDark
                      ? "bg-gray-800 border-gray-700"
                      : "bg-white border-gray-200"
                  }`}
                >
                  <div className="flex items-start justify-between">
                    <button
                      onClick={() => getPluginDetail(plugin.id)}
                      className="text-left flex-1"
                    >
                      <div className="font-medium text-gray-900 dark:text-gray-100">
                        {plugin.name}
                        {plugin.tags?.includes("official") && (
                          <span className="ml-2 px-1.5 py-0.5 text-[10px] rounded bg-blue-100 text-blue-700 dark:bg-blue-900/30 dark:text-blue-400">
                            {t("pluginMarket.official")}
                          </span>
                        )}
                        {plugin.type === "python" && (
                          <span className="ml-2 px-1.5 py-0.5 text-[10px] rounded bg-green-100 text-green-700 dark:bg-green-900/30 dark:text-green-400">
                            Python
                          </span>
                        )}
                      </div>
                      <div className="text-xs text-gray-500 dark:text-gray-400 mt-0.5">
                        {plugin.author} · v{plugin.version}
                      </div>
                      {plugin.description && (
                        <p className="mt-1.5 text-sm text-gray-600 dark:text-gray-400 line-clamp-2">
                          {plugin.description}
                        </p>
                      )}
                    </button>
                    <button
                      onClick={() =>
                        installed
                          ? promptUninstall(plugin.id)
                          : handleInstall(plugin)
                      }
                      disabled={operatingId === plugin.id}
                      className={`ml-3 shrink-0 px-3 py-1.5 text-sm rounded-lg transition-colors ${
                        operatingId === plugin.id
                          ? "bg-gray-300 text-gray-500 cursor-not-allowed dark:bg-gray-700 dark:text-gray-500"
                          : installed
                            ? isDark
                              ? "text-red-400 hover:bg-red-900/30 border border-red-800/50"
                              : "text-red-600 hover:bg-red-50 border border-red-200"
                            : "bg-blue-600 text-white hover:bg-blue-700"
                      }`}
                    >
                      {operatingId === plugin.id
                        ? t("common.loading")
                        : installed
                          ? t("pluginMarket.uninstall")
                          : t("pluginMarket.install")}
                    </button>
                  </div>
                </div>
              );
            })}
            {totalPages > 1 && (
              <div
                className={`flex items-center justify-center gap-2 py-3 border-t ${
                  isDark ? "border-gray-700" : "border-gray-200"
                }`}
              >
                <button
                  onClick={() => void setPage(Math.max(1, safePage - 1))}
                  disabled={safePage <= 1 || isLoading}
                  className="px-3 py-1 text-xs rounded border border-gray-300 dark:border-gray-600 disabled:opacity-30 hover:bg-gray-100 dark:hover:bg-gray-700"
                >
                  {t("common.prevPage")}
                </button>
                <span
                  className={`text-xs ${isDark ? "text-gray-400" : "text-gray-500"}`}
                >
                  {t("pluginMarket.pageIndicator", {
                    page: safePage,
                    total: totalPages,
                  })}
                </span>
                <button
                  onClick={() =>
                    void setPage(Math.min(totalPages, safePage + 1))
                  }
                  disabled={safePage >= totalPages || isLoading}
                  className="px-3 py-1 text-xs rounded border border-gray-300 dark:border-gray-600 disabled:opacity-30 hover:bg-gray-100 dark:hover:bg-gray-700"
                >
                  {t("common.nextPage")}
                </button>
              </div>
            )}
          </div>
        )}

        {/* 详情弹窗 */}
        {showDetail && selectedPlugin && (
          <div
            className="fixed inset-0 z-50 flex items-center justify-center bg-black/50 p-4"
            onClick={closeDetail}
          >
            <div
              className={`w-full max-w-md rounded-xl p-6 ${
                isDark ? "bg-gray-800" : "bg-white"
              }`}
              onClick={(e) => e.stopPropagation()}
            >
              <div className="flex items-start justify-between">
                <div>
                  <h3 className="text-lg font-semibold text-gray-900 dark:text-gray-100">
                    {selectedPlugin.name}
                  </h3>
                  <div className="text-xs text-gray-500 dark:text-gray-400 mt-1">
                    v{selectedPlugin.version} · {selectedPlugin.author}
                  </div>
                </div>
                <button
                  onClick={closeDetail}
                  className="text-gray-400 hover:text-gray-600 dark:hover:text-gray-200"
                >
                  ✕
                </button>
              </div>
              {selectedPlugin.description && (
                <p className="mt-3 text-sm text-gray-600 dark:text-gray-400">
                  {selectedPlugin.description}
                </p>
              )}
              <div className="mt-4 text-xs text-gray-500 dark:text-gray-400 space-y-1">
                {selectedPlugin.license && (
                  <div>
                    {t("pluginMarket.licenseLabel")} {selectedPlugin.license}
                  </div>
                )}
                {selectedPluginRepositoryUrl && (
                  <div>
                    {t("pluginMarket.repositoryLabel")}{" "}
                    <a
                      href={selectedPluginRepositoryUrl}
                      target="_blank"
                      rel="noreferrer"
                      className="text-blue-500 hover:underline"
                    >
                      {selectedPluginRepositoryUrl}
                    </a>
                  </div>
                )}
                {selectedPlugin.tags && selectedPlugin.tags.length > 0 && (
                  <div>
                    {t("pluginMarket.tagsLabel")}{" "}
                    {selectedPlugin.tags.join(", ")}
                  </div>
                )}
              </div>
              {selectedPluginVersions.length > 0 && (
                <div className="mt-4">
                  <div className="text-xs font-semibold text-gray-500 dark:text-gray-400 mb-1">
                    {t("pluginMarket.versionsLabel")}
                  </div>
                  <div className="max-h-40 overflow-y-auto space-y-1">
                    {selectedPluginVersions.map((version) => (
                      <div
                        key={version.version}
                        className="flex items-center justify-between gap-3 text-xs text-gray-600 dark:text-gray-300"
                      >
                        <span className="font-mono">v{version.version}</span>
                        <span className="text-gray-400 dark:text-gray-500">
                          {version.publishedAt}
                        </span>
                      </div>
                    ))}
                  </div>
                </div>
              )}
            </div>
          </div>
        )}

        {/* 卸载确认 */}
        <ConfirmDialog
          open={!!confirmUninstallId}
          title={t("pluginMarket.confirmUninstallTitle")}
          message={t("pluginMarket.confirmUninstallMsg")}
          confirmText={t("pluginMarket.uninstall")}
          variant="danger"
          onConfirm={() => {
            if (confirmUninstallId) {
              handleUninstall(confirmUninstallId);
            }
          }}
          onCancel={cancelUninstall}
        />
      </div>
    </div>
  );
}

export default PluginMarketPage;
