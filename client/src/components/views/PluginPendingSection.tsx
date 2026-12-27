import { useTranslation } from "react-i18next";
import type { PendingPlugin } from "../../services/pluginMarketplaceService";

interface PluginPendingSectionProps {
  plugins: PendingPlugin[];
  isDark: boolean;
  onRefresh: () => void;
}

export function PluginPendingSection({
  plugins,
  isDark,
  onRefresh,
}: PluginPendingSectionProps) {
  const { t } = useTranslation();
  if (plugins.length === 0) return null;

  return (
    <div className="mb-6">
      <div className="flex items-center justify-between mb-3">
        <h2 className="text-lg font-semibold text-amber-700 dark:text-amber-400">
          {t("pluginMarket.pendingSection", { count: plugins.length })}
        </h2>
        <button
          onClick={onRefresh}
          className="text-xs px-2 py-1 rounded-md text-gray-500 hover:text-gray-700 dark:text-gray-400 dark:hover:text-gray-200"
        >
          {t("common.refresh")}
        </button>
      </div>
      <div className="grid grid-cols-1 sm:grid-cols-2 gap-3">
        {plugins.map((plugin) => (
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
                {t("pluginMarket.pendingBadge")}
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
  );
}
