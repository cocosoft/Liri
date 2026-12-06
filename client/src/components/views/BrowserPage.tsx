/**
 * 独立浏览器窗口面板（`/browser`，仅桌面端可用）
 *
 * 方案：`.trae/specs/tauri-browser-panel.md`（M1–M4）。
 * - 工具栏：地址栏 / 打开 / 后退 / 前进 / 刷新 / 读取本页 / 关闭
 * - 读取结果：标题、URL、字符数、是否截断、正文预览
 * - 操作：复制正文 / 插入输入框（不自动发送）/ 在系统浏览器打开
 *
 * 非 Tauri（浏览器模式）⇒ 显示「仅桌面端可用」，所有操作 no-op。
 */
import { useCallback, useEffect, useState } from "react";
import { useTranslation } from "react-i18next";
import { useNavigate } from "react-router-dom";
import {
  BROWSER_DEFAULT_URL,
  BROWSER_READ_MAX_CHARS,
  browserBack,
  browserForward,
  browserReload,
  buildComposerPayload,
  closeBrowserWindow,
  getBrowserUrl,
  listenBrowserNavigated,
  navigateBrowser,
  normalizeBrowserInput,
  openBrowserWindow,
  readBrowserPage,
  type PageContent,
} from "../../lib/browserWindow";
import { insertComposerText } from "../../lib/composerBridge";
import { isTauriRuntime } from "../../lib/tauriRuntime";
import { createLogger } from "../../utils/logger";

const logger = createLogger("components:browserPage");

/** 打开系统浏览器（Tauri shell 插件；浏览器环境退回 window.open） */
async function openInSystemBrowser(url: string): Promise<void> {
  if (isTauriRuntime()) {
    const { open } = await import("@tauri-apps/plugin-shell");
    await open(url);
    return;
  }
  window.open(url, "_blank", "noopener,noreferrer");
}

export default function BrowserPage() {
  const { t } = useTranslation();
  const navigate = useNavigate();
  const supported = isTauriRuntime();

  const [address, setAddress] = useState(BROWSER_DEFAULT_URL);
  const [page, setPage] = useState<PageContent | null>(null);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [notice, setNotice] = useState<string | null>(null);

  // 地址栏跟随窗口内导航（Rust on_navigation → 主窗口事件）
  useEffect(() => {
    let unlisten: (() => void) | null = null;
    let disposed = false;
    void listenBrowserNavigated((url) => setAddress(url)).then((fn) => {
      if (disposed) fn();
      else unlisten = fn;
    });
    return () => {
      disposed = true;
      unlisten?.();
    };
  }, []);

  const run = useCallback(
    async (
      action: () => Promise<unknown>,
      successText?: string,
    ): Promise<unknown> => {
      setBusy(true);
      setError(null);
      setNotice(null);
      try {
        const result = await action();
        if (result === "unsupported") {
          setError(t("browser.unsupported", "仅桌面端可用"));
          return result;
        }
        if (successText) setNotice(successText);
        return result;
      } catch (e) {
        const message = e instanceof Error ? e.message : String(e);
        logger.warn("浏览器面板操作失败", { error: message });
        setError(message);
        return null;
      } finally {
        setBusy(false);
      }
    },
    [t],
  );

  const resolveAddress = useCallback((): string | null => {
    const normalized = normalizeBrowserInput(address);
    if (!normalized) {
      setError(t("browser.invalidUrl", "地址无效：仅支持 http/https"));
      return null;
    }
    return normalized;
  }, [address, t]);

  const handleOpen = useCallback(async () => {
    const url = resolveAddress();
    if (!url) return;
    await run(() => openBrowserWindow(url), t("browser.opened", "已打开浏览器窗口"));
    setAddress(url);
  }, [resolveAddress, run, t]);

  const handleNavigate = useCallback(async () => {
    const url = resolveAddress();
    if (!url) return;
    await run(() => navigateBrowser(url));
    setAddress(url);
  }, [resolveAddress, run, t]);

  const handleRead = useCallback(async () => {
    const result = (await run(() => readBrowserPage())) as PageContent | null;
    if (!result) return;
    setPage(result);
    if (result.url) setAddress(result.url);
    setNotice(
      t("browser.readSuccess", "已读取本页正文（{{chars}} 字符）", {
        chars: result.text.length,
      }),
    );
  }, [run, t]);

  const handleCopy = useCallback(async () => {
    if (!page) return;
    try {
      await navigator.clipboard.writeText(buildComposerPayload(page));
      setNotice(t("browser.copySuccess", "已复制正文"));
    } catch (e) {
      setError(e instanceof Error ? e.message : String(e));
    }
  }, [page, t]);

  const handleInsert = useCallback(() => {
    if (!page) return;
    const inserted = insertComposerText(buildComposerPayload(page));
    setNotice(
      inserted
        ? t("browser.insertSuccess", "已插入输入框（未发送）")
        : t("browser.insertPending", "输入框尚未挂载，已暂存；进入对话后自动插入"),
    );
    navigate("/chat");
  }, [navigate, page, t]);

  const handleExternal = useCallback(async () => {
    const url = page?.url ?? normalizeBrowserInput(address);
    if (!url) return;
    try {
      await openInSystemBrowser(url);
    } catch (e) {
      setError(e instanceof Error ? e.message : String(e));
    }
  }, [address, page]);

  const handleClose = useCallback(async () => {
    await run(() => closeBrowserWindow(), t("browser.closed", "已关闭浏览器窗口"));
  }, [run, t]);

  const handleRefreshAddress = useCallback(async () => {
    try {
      const url = await getBrowserUrl();
      if (url) setAddress(url);
    } catch (e) {
      setError(e instanceof Error ? e.message : String(e));
    }
  }, []);

  if (!supported) {
    return (
      <div className="mx-auto max-w-3xl px-6 py-10">
        <h1 className="text-lg font-semibold text-gray-800 dark:text-gray-100">
          {t("browser.title", "浏览器")}
        </h1>
        <p className="mt-3 rounded-lg border border-amber-400/30 bg-amber-400/[0.06] px-3 py-2 text-sm text-amber-700 dark:text-amber-300">
          {t(
            "browser.unsupported",
            "仅桌面端可用：请在 Liri 桌面应用中打开本页。",
          )}
        </p>
      </div>
    );
  }

  return (
    <div className="mx-auto flex h-full max-w-4xl flex-col gap-3 px-6 py-6">
      <div className="flex items-center gap-2">
        <h1 className="text-lg font-semibold text-gray-800 dark:text-gray-100">
          {t("browser.title", "浏览器")}
        </h1>
        <button
          type="button"
          onClick={() => void handleRefreshAddress()}
          className="text-xs text-gray-400 hover:text-gray-600 dark:hover:text-gray-200"
          title={t("browser.syncAddress", "回显当前地址")}
        >
          ⟳
        </button>
      </div>

      {/* 工具栏 */}
      <div className="flex flex-wrap items-center gap-1.5">
        <button
          type="button"
          disabled={busy}
          onClick={() => void run(() => browserBack())}
          className="rounded px-2 py-1 text-xs bg-gray-100 dark:bg-gray-800 text-gray-600 dark:text-gray-300 hover:bg-gray-200 dark:hover:bg-gray-700 disabled:opacity-50"
        >
          {t("browser.back", "后退")}
        </button>
        <button
          type="button"
          disabled={busy}
          onClick={() => void run(() => browserForward())}
          className="rounded px-2 py-1 text-xs bg-gray-100 dark:bg-gray-800 text-gray-600 dark:text-gray-300 hover:bg-gray-200 dark:hover:bg-gray-700 disabled:opacity-50"
        >
          {t("browser.forward", "前进")}
        </button>
        <button
          type="button"
          disabled={busy}
          onClick={() => void run(() => browserReload())}
          className="rounded px-2 py-1 text-xs bg-gray-100 dark:bg-gray-800 text-gray-600 dark:text-gray-300 hover:bg-gray-200 dark:hover:bg-gray-700 disabled:opacity-50"
        >
          {t("browser.reload", "刷新")}
        </button>
        <input
          value={address}
          onChange={(e) => setAddress(e.target.value)}
          onKeyDown={(e) => {
            if (e.key === "Enter") void handleNavigate();
          }}
          aria-label={t("browser.address", "地址")}
          placeholder={t("browser.addressPlaceholder", "输入网址，例如 example.com")}
          className="min-w-[240px] flex-1 rounded border border-gray-300 dark:border-gray-700 bg-white dark:bg-gray-900 px-2 py-1 text-sm text-gray-800 dark:text-gray-100"
        />
        <button
          type="button"
          disabled={busy}
          onClick={() => void handleOpen()}
          className="rounded px-2.5 py-1 text-xs bg-blue-500 text-white hover:bg-blue-600 disabled:opacity-50"
        >
          {t("browser.open", "打开")}
        </button>
        <button
          type="button"
          disabled={busy}
          onClick={() => void handleRead()}
          className="rounded px-2.5 py-1 text-xs bg-gray-700 text-white hover:bg-gray-800 disabled:opacity-50"
        >
          {t("browser.read", "读取本页")}
        </button>
        <button
          type="button"
          disabled={busy}
          onClick={() => void handleClose()}
          className="rounded px-2.5 py-1 text-xs bg-gray-100 dark:bg-gray-800 text-gray-500 dark:text-gray-400 hover:bg-gray-200 dark:hover:bg-gray-700 disabled:opacity-50"
        >
          {t("browser.close", "关闭窗口")}
        </button>
      </div>

      {error && (
        <p className="rounded border border-red-400/30 bg-red-400/[0.06] px-3 py-2 text-xs text-red-600 dark:text-red-300">
          {error}
        </p>
      )}
      {notice && !error && (
        <p className="rounded border border-emerald-400/30 bg-emerald-400/[0.06] px-3 py-2 text-xs text-emerald-700 dark:text-emerald-300">
          {notice}
        </p>
      )}

      {/* 读取结果 */}
      <div className="flex min-h-0 flex-1 flex-col rounded-lg border border-gray-200 dark:border-gray-700 bg-white dark:bg-gray-900">
        {page ? (
          <>
            <div className="border-b border-gray-100 dark:border-gray-800 px-3 py-2">
              <div className="truncate text-sm font-medium text-gray-800 dark:text-gray-100">
                {page.title || t("browser.untitled", "（无标题）")}
              </div>
              <div className="truncate text-[11px] text-gray-400">
                {page.url}
              </div>
              <div className="mt-0.5 text-[11px] text-gray-500 dark:text-gray-400">
                {t("browser.pageMeta", "{{chars}} 字符", {
                  chars: page.text.length,
                })}
                {page.truncated
                  ? ` · ${t("browser.truncated", "已截断（上限 {{max}}）", {
                      max: BROWSER_READ_MAX_CHARS.toLocaleString(),
                    })}`
                  : ""}
              </div>
            </div>
            <pre className="min-h-0 flex-1 overflow-auto whitespace-pre-wrap break-words px-3 py-2 text-xs leading-relaxed text-gray-700 dark:text-gray-300">
              {page.text}
            </pre>
            <div className="flex flex-wrap gap-2 border-t border-gray-100 dark:border-gray-800 px-3 py-2">
              <button
                type="button"
                onClick={() => void handleCopy()}
                className="rounded px-2 py-1 text-xs bg-gray-100 dark:bg-gray-800 text-gray-600 dark:text-gray-300 hover:bg-gray-200 dark:hover:bg-gray-700"
              >
                {t("browser.copy", "复制正文")}
              </button>
              <button
                type="button"
                onClick={handleInsert}
                className="rounded px-2 py-1 text-xs bg-blue-500 text-white hover:bg-blue-600"
              >
                {t("browser.insert", "插入输入框")}
              </button>
              <button
                type="button"
                onClick={() => void handleExternal()}
                className="rounded px-2 py-1 text-xs bg-gray-100 dark:bg-gray-800 text-gray-600 dark:text-gray-300 hover:bg-gray-200 dark:hover:bg-gray-700"
              >
                {t("browser.external", "在系统浏览器打开")}
              </button>
            </div>
          </>
        ) : (
          <div className="flex flex-1 items-center justify-center px-6 text-sm text-gray-400 dark:text-gray-500">
            {t(
              "browser.empty",
              "点击「读取本页」获取当前窗口的页面正文（登录态内容也可读取）。",
            )}
          </div>
        )}
      </div>
    </div>
  );
}
