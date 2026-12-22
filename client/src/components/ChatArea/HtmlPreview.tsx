/**
 * HtmlPreview — HTML 文件预览（对标 dsh：静态安全预览 + 可交互沙箱预览）
 *
 * - 静态预览（默认）：读取文件文本，经 DOMPurify 清洗并注入限制性 CSP 后写入 srcDoc，
 *   iframe sandbox 为空：不执行脚本、不发起网络请求、不可跳转；
 * - 交互预览：走 `/api/file/html/` 路径段 URL，页面内相对资源可正常加载且允许脚本，
 *   但 sandbox 不含 allow-same-origin（不透明源，无法访问宿主应用）。
 */
import { useEffect, useState } from "react";
import { useTranslation } from "react-i18next";
import { http } from "../../services/httpClient";
import { buildBackendFileHtmlUrl } from "../../services/backendUrl";
import { handleClientError } from "../../utils/handleError";
import type { FilePreview } from "../../types";
import {
  buildStaticHtmlDocument,
  summarizeStaticHtmlRestrictions,
  type StaticHtmlRestrictions,
} from "./htmlPreviewDocument";

interface HtmlPreviewProps {
  file: FilePreview;
}

export default function HtmlPreview({ file }: HtmlPreviewProps) {
  const { t } = useTranslation();
  const [interactive, setInteractive] = useState(false);
  const [staticDoc, setStaticDoc] = useState<string | null>(null);
  const [restrictions, setRestrictions] =
    useState<StaticHtmlRestrictions | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [reloadTick, setReloadTick] = useState(0);

  useEffect(() => {
    let cancelled = false;
    setStaticDoc(null);
    setRestrictions(null);
    setError(null);

    async function load() {
      try {
        const blobRes = await http.get<Blob>(
          `/api/file/stream?path=${encodeURIComponent(file.path)}`,
          { responseType: "blob" },
        );
        if (blobRes.ok === false) {
          throw new Error(
            blobRes.error?.message || t("chat.fileLoadFailed", "文件加载失败"),
          );
        }
        const source = await (blobRes.data as Blob).text();
        if (cancelled) return;
        setRestrictions(summarizeStaticHtmlRestrictions(source));
        setStaticDoc(buildStaticHtmlDocument(source));
      } catch (err) {
        if (cancelled) return;
        handleClientError(err, {
          module: "components:chat:HtmlPreview",
          action: "loadStatic",
        });
        setError(err instanceof Error ? err.message : String(err));
      }
    }

    void load();
    return () => {
      cancelled = true;
    };
  }, [file.path, t, reloadTick]);

  const modeButtonClass = (active: boolean) =>
    `rounded px-2 py-0.5 transition-colors ${
      active
        ? "bg-blue-600 text-white"
        : "text-gray-600 hover:bg-gray-200 dark:text-gray-300 dark:hover:bg-gray-700"
    }`;

  return (
    <div className="flex h-full min-h-0 flex-col">
      <div className="flex shrink-0 items-center gap-1 border-b border-gray-200 bg-gray-50 px-3 py-1.5 text-xs dark:border-gray-700 dark:bg-gray-800">
        <button
          type="button"
          aria-pressed={!interactive}
          onClick={() => setInteractive(false)}
          className={modeButtonClass(!interactive)}
        >
          {t("chat.htmlStaticMode", "静态预览")}
        </button>
        <button
          type="button"
          aria-pressed={interactive}
          onClick={() => setInteractive(true)}
          title={t(
            "chat.htmlInteractiveHint",
            "允许脚本与外链，在隔离沙箱中运行",
          )}
          className={modeButtonClass(interactive)}
        >
          {t("chat.htmlInteractiveMode", "交互预览")}
        </button>
      </div>
      {!interactive &&
        restrictions &&
        (restrictions.scripts > 0 || restrictions.resources > 0) && (
          <div
            data-testid="html-static-notice"
            className="flex shrink-0 items-center justify-between gap-2 border-b border-amber-200 bg-amber-50 px-3 py-1 text-[11px] text-amber-800 dark:border-amber-900/40 dark:bg-amber-950/30 dark:text-amber-200"
          >
            <span>
              {t(
                "chat.htmlStaticRestrictedHint",
                "静态预览已禁用脚本与外部/相对资源",
              )}
            </span>
            <button
              type="button"
              onClick={() => setInteractive(true)}
              className="shrink-0 rounded border border-amber-300 px-1.5 py-0.5 hover:bg-amber-100 dark:border-amber-800 dark:hover:bg-amber-900/40"
            >
              {t("chat.htmlSwitchInteractive", "切换到交互预览")}
            </button>
          </div>
        )}
      <div className="min-h-0 flex-1 bg-white dark:bg-gray-900">
        {interactive ? (
          <iframe
            title={file.name}
            src={buildBackendFileHtmlUrl(file.path)}
            sandbox="allow-scripts allow-forms allow-popups allow-modals"
            data-testid="html-preview-interactive"
            className="h-full w-full border-0"
          />
        ) : error ? (
          <div className="flex h-full items-center justify-center p-8">
            <div className="text-center">
              <p className="mb-2 text-sm text-red-500 dark:text-red-400">
                {t("chat.previewRenderFailed", "预览渲染失败")}
              </p>
              <p className="mb-3 break-all text-xs text-gray-400 dark:text-gray-500">
                {error}
              </p>
              <button
                type="button"
                onClick={() => setReloadTick((v) => v + 1)}
                className="rounded bg-blue-600 px-3 py-1 text-xs text-white transition-colors hover:bg-blue-700"
              >
                {t("common.retry", "重试")}
              </button>
            </div>
          </div>
        ) : staticDoc ? (
          <iframe
            title={file.name}
            srcDoc={staticDoc}
            sandbox=""
            data-testid="html-preview-static"
            className="h-full w-full border-0"
          />
        ) : (
          <div
            role="status"
            aria-live="polite"
            className="flex h-full items-center justify-center text-xs text-gray-400 dark:text-gray-500"
          >
            {t("common.loading", "加载中...")}
          </div>
        )}
      </div>
    </div>
  );
}
