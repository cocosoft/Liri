import { useEffect } from "react";
import { useTranslation } from "react-i18next";
import type {
  MarketplacePlugin,
  MarketplacePluginVersion,
} from "../../services/pluginMarketplaceService";
import { safeExternalHttpUrl } from "../../utils/externalUrl";

interface PluginDetailModalProps {
  plugin: MarketplacePlugin;
  versions: MarketplacePluginVersion[];
  isDark: boolean;
  isInstalled: boolean;
  installing: boolean;
  onClose: () => void;
  onInstall: () => void;
  onUninstall: () => void;
}

export function PluginDetailModal({
  plugin,
  versions,
  isDark,
  isInstalled,
  installing,
  onClose,
  onInstall,
  onUninstall,
}: PluginDetailModalProps) {
  const { t } = useTranslation();

  useEffect(() => {
    const handleKeyDown = (e: KeyboardEvent) => {
      if (e.key !== "Escape" || installing) return;
      onClose();
    };
    window.addEventListener("keydown", handleKeyDown);
    return () => window.removeEventListener("keydown", handleKeyDown);
  }, [onClose, installing]);

  const repositoryUrl = safeExternalHttpUrl(plugin.repository);
  const homepageUrl = safeExternalHttpUrl(plugin.homepage);

  return (
    <div
      className="fixed inset-0 z-50 flex items-center justify-center bg-black/50 p-4"
      onClick={() => {
        if (!installing) onClose();
      }}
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
              {plugin.name}
            </h3>
            <div className="text-xs text-gray-500 dark:text-gray-400 mt-1">
              v{plugin.version} · {plugin.author}
            </div>
          </div>
          <button
            onClick={onClose}
            disabled={installing}
            className="text-gray-400 hover:text-gray-600 dark:hover:text-gray-200 disabled:opacity-50"
          >
            ✕
          </button>
        </div>
        {plugin.description && (
          <p className="mt-3 text-sm text-gray-600 dark:text-gray-400">
            {plugin.description}
          </p>
        )}
        <div className="mt-4 text-xs text-gray-500 dark:text-gray-400 space-y-1">
          {plugin.license && (
            <div>
              {t("pluginMarket.licenseLabel")} {plugin.license}
            </div>
          )}
          {repositoryUrl && (
            <div>
              {t("pluginMarket.repositoryLabel")}{" "}
              <a
                href={repositoryUrl}
                target="_blank"
                rel="noreferrer"
                className="text-blue-500 hover:underline"
              >
                {repositoryUrl}
              </a>
            </div>
          )}
          {homepageUrl && (
            <div>
              {t("pluginMarket.homepageLabel")}{" "}
              <a
                href={homepageUrl}
                target="_blank"
                rel="noreferrer"
                className="text-blue-500 hover:underline"
              >
                {homepageUrl}
              </a>
            </div>
          )}
          {plugin.tags && plugin.tags.length > 0 && (
            <div>
              {t("pluginMarket.tagsLabel")} {plugin.tags.join(", ")}
            </div>
          )}
        </div>
        {versions.length > 0 && (
          <div className="mt-4">
            <div className="text-xs font-semibold text-gray-500 dark:text-gray-400 mb-1">
              {t("pluginMarket.versionsLabel")}
            </div>
            <div className="max-h-40 overflow-y-auto space-y-1">
              {versions.map((version) => (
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
        <div className="mt-5 flex justify-end gap-2">
          {isInstalled ? (
            <button
              onClick={onUninstall}
              disabled={installing}
              className="px-3 py-1.5 text-sm rounded-lg bg-red-100 hover:bg-red-200 text-red-700 dark:bg-red-900/30 dark:hover:bg-red-900/50 dark:text-red-400 transition-colors disabled:opacity-50"
            >
              {t("pluginMarket.uninstall")}
            </button>
          ) : (
            <button
              onClick={onInstall}
              disabled={installing}
              className={`px-3 py-1.5 text-sm rounded-lg transition-colors ${
                installing
                  ? "bg-blue-400 text-white cursor-not-allowed"
                  : "bg-blue-600 text-white hover:bg-blue-700"
              }`}
            >
              {installing ? t("common.loading") : t("pluginMarket.install")}
            </button>
          )}
        </div>
      </div>
    </div>
  );
}
