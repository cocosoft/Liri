/**
 * RemoteTemplatePanel — 远程文档模板市场入口（2026-12-20）
 *
 * 数据来自 `GET /v1/doc/templates/remote`（`LIRI_DOC_TEMPLATE_REGISTRY_URL` 配置后可用），
 * 安装/更新与卸载分别走 `POST .../install` 与 `POST .../uninstall`（后端 admin 校验）。
 * 未配置注册表时展示提示而不是报错；刷新失败按后端离线缓存如实标记。
 */

import { useCallback, useEffect, useState } from "react";
import { useTranslation } from "react-i18next";
import { officeService } from "../../../services/officeService";
import { handleClientError } from "../../../utils/handleError";
import type {
  RemoteTemplateListData,
  RemoteTemplateSummary,
} from "../../../types/office";

/** 从 httpClient 结构化错误体取后端错误码（不靠文案匹配，CS02） */
function errorCode(err: { payload?: unknown } | undefined): string | undefined {
  const payload = err?.payload as { error?: { code?: unknown } } | undefined;
  return typeof payload?.error?.code === "string"
    ? payload.error.code
    : undefined;
}

interface RemoteTemplatePanelProps {
  /** 安装/卸载成功后通知父级刷新 /v1/doc/status（模板下拉与计数同步） */
  onChanged?: () => void;
}

export default function RemoteTemplatePanel({
  onChanged,
}: RemoteTemplatePanelProps) {
  const { t } = useTranslation();
  const [data, setData] = useState<RemoteTemplateListData | null>(null);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);
  const [notConfigured, setNotConfigured] = useState(false);
  const [busyName, setBusyName] = useState<string | null>(null);

  const load = useCallback(
    async (refresh = false) => {
      setLoading(true);
      setError(null);
      try {
        const res = await officeService.getRemoteTemplates({ refresh });
        if (res.ok === false) {
          const code = errorCode(res.error);
          if (code === "DOC_TEMPLATE_REGISTRY_NOT_CONFIGURED") {
            setNotConfigured(true);
            setData(null);
            return;
          }
          setNotConfigured(false);
          setError(res.error?.message || t("office.remoteTemplatesLoadFailed"));
          return;
        }
        setNotConfigured(false);
        setData(res.data?.data ?? null);
      } catch (err) {
        handleClientError(err, {
          module: "views:office:RemoteTemplatePanel",
          action: "load",
        });
        setError(t("office.remoteTemplatesLoadFailed"));
      } finally {
        setLoading(false);
      }
    },
    [t],
  );

  useEffect(() => {
    void load(false);
  }, [load]);

  const handleInstall = useCallback(
    async (name: string) => {
      if (busyName) return;
      setBusyName(name);
      setError(null);
      try {
        const res = await officeService.installRemoteTemplate(name);
        if (res.ok === false) {
          setError(
            res.error?.message || t("office.remoteTemplateActionFailed"),
          );
          return;
        }
        await load(false);
        onChanged?.();
      } catch (err) {
        handleClientError(err, {
          module: "views:office:RemoteTemplatePanel",
          action: "install",
        });
        setError(t("office.remoteTemplateActionFailed"));
      } finally {
        setBusyName(null);
      }
    },
    [busyName, load, onChanged, t],
  );

  const handleUninstall = useCallback(
    async (name: string) => {
      if (busyName) return;
      setBusyName(name);
      setError(null);
      try {
        const res = await officeService.uninstallRemoteTemplate(name);
        if (res.ok === false) {
          setError(
            res.error?.message || t("office.remoteTemplateActionFailed"),
          );
          return;
        }
        await load(false);
        onChanged?.();
      } catch (err) {
        handleClientError(err, {
          module: "views:office:RemoteTemplatePanel",
          action: "uninstall",
        });
        setError(t("office.remoteTemplateActionFailed"));
      } finally {
        setBusyName(null);
      }
    },
    [busyName, load, onChanged, t],
  );

  function renderTemplate(tmpl: RemoteTemplateSummary) {
    const busy = busyName === tmpl.name;
    const title = tmpl.displayName?.trim() || tmpl.name;
    return (
      <div
        key={tmpl.name}
        className="border border-gray-200 dark:border-gray-700 rounded-xl p-4"
      >
        <div className="flex items-start justify-between gap-2">
          <div className="min-w-0">
            <div className="flex items-center gap-2 flex-wrap">
              <span className="text-sm font-semibold text-gray-900 dark:text-white">
                {title}
              </span>
              {title !== tmpl.name && (
                <code className="text-[11px] text-gray-400">{tmpl.name}</code>
              )}
              {tmpl.version && (
                <span className="text-[11px] text-gray-400">
                  v{tmpl.version}
                </span>
              )}
              {tmpl.installed && (
                <span className="px-1.5 py-0.5 text-[11px] rounded bg-green-50 text-green-700 dark:bg-green-900/30 dark:text-green-300">
                  {t("office.remoteTemplateInstalled")}
                </span>
              )}
              {tmpl.installed && tmpl.updateAvailable && (
                <span className="px-1.5 py-0.5 text-[11px] rounded bg-amber-50 text-amber-700 dark:bg-amber-900/30 dark:text-amber-300">
                  {t("office.remoteTemplateUpdateAvailable")}
                </span>
              )}
            </div>
            {tmpl.description && (
              <p className="text-xs text-gray-500 dark:text-gray-400 mt-1">
                {tmpl.description}
              </p>
            )}
            {tmpl.tags && tmpl.tags.length > 0 && (
              <div className="flex flex-wrap gap-1 mt-1.5">
                {tmpl.tags.map((tag) => (
                  <span
                    key={tag}
                    className="px-1.5 py-0.5 text-[11px] rounded bg-gray-100 dark:bg-gray-800 text-gray-500 dark:text-gray-400"
                  >
                    {tag}
                  </span>
                ))}
              </div>
            )}
            {tmpl.installed && tmpl.installedVersion && (
              <div className="text-[11px] text-gray-400 mt-1">
                {t("office.remoteTemplateInstalledVersion", {
                  version: tmpl.installedVersion,
                })}
              </div>
            )}
          </div>
          <div className="flex items-center gap-2 shrink-0">
            {!tmpl.installed ? (
              <button
                type="button"
                onClick={() => void handleInstall(tmpl.name)}
                disabled={busy}
                className="px-3 py-1.5 text-xs bg-blue-600 text-white rounded-lg hover:bg-blue-700 transition-colors disabled:opacity-50"
              >
                {t("office.remoteTemplateInstall")}
              </button>
            ) : (
              <>
                {tmpl.updateAvailable && (
                  <button
                    type="button"
                    onClick={() => void handleInstall(tmpl.name)}
                    disabled={busy}
                    className="px-3 py-1.5 text-xs bg-amber-600 text-white rounded-lg hover:bg-amber-700 transition-colors disabled:opacity-50"
                  >
                    {t("office.remoteTemplateUpdate")}
                  </button>
                )}
                <button
                  type="button"
                  onClick={() => void handleUninstall(tmpl.name)}
                  disabled={busy}
                  className="px-3 py-1.5 text-xs border border-gray-300 dark:border-gray-600 text-gray-600 dark:text-gray-300 rounded-lg hover:bg-gray-100 dark:hover:bg-gray-800 transition-colors disabled:opacity-50"
                >
                  {t("office.remoteTemplateUninstall")}
                </button>
              </>
            )}
          </div>
        </div>
      </div>
    );
  }

  return (
    <section className="mb-6">
      <div className="flex items-center justify-between mb-3">
        <h2 className="text-sm font-semibold text-gray-700 dark:text-gray-300">
          {t("office.remoteTemplatesTitle")}
        </h2>
        <button
          type="button"
          onClick={() => void load(true)}
          disabled={loading}
          className="text-xs text-blue-600 dark:text-blue-400 hover:underline disabled:opacity-50"
        >
          {t("office.remoteTemplatesRefresh")}
        </button>
      </div>

      {notConfigured ? (
        <p className="text-xs text-gray-500 dark:text-gray-400">
          {t("office.remoteTemplatesNotConfigured")}
        </p>
      ) : loading && !data ? (
        <div className="text-xs text-gray-400 animate-pulse">
          {t("office.remoteTemplatesLoading")}
        </div>
      ) : (
        <>
          {error && (
            <div className="mb-2 text-xs text-red-600 dark:text-red-400">
              {error}
            </div>
          )}
          {data && (
            <div className="space-y-3">
              <div className="flex items-center gap-2 flex-wrap text-[11px] text-gray-400">
                {data.registryUrl && <code>{data.registryUrl}</code>}
                {data.stale && (
                  <span className="text-amber-600 dark:text-amber-400">
                    {t("office.remoteTemplateStaleCache")}
                  </span>
                )}
              </div>
              {data.templates.length === 0 ? (
                <div className="border border-dashed border-gray-300 dark:border-gray-700 rounded-xl p-6 text-center text-xs text-gray-400">
                  {t("office.remoteTemplatesEmpty")}
                </div>
              ) : (
                data.templates.map(renderTemplate)
              )}
            </div>
          )}
        </>
      )}
    </section>
  );
}
