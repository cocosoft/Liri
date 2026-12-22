/**
 * HtmlPreview — HTML 文件预览（对标 dsh：静态安全预览 + 可交互沙箱预览）
 *
 * - 静态预览（默认）：读取文件文本，经 DOMPurify 清洗并注入限制性 CSP 后写入 srcDoc，
 *   iframe sandbox 为空：不执行脚本、不发起网络请求、不可跳转；
 * - 交互预览：走 `/api/file/html/` 路径段 URL，页面内相对资源可正常加载且允许脚本，
 *   但 sandbox 不含 allow-same-origin（不透明源，无法访问宿主应用）。
 */
import { useCallback, useEffect, useState } from "react";
import { useTranslation } from "react-i18next";
import { http } from "../../services/httpClient";
import { handleClientError } from "../../utils/handleError";
import type { FilePreview } from "../../types";
import {
  buildStaticHtmlDocument,
  summarizeStaticHtmlRestrictions,
  type StaticHtmlRestrictions,
} from "./htmlPreviewDocument";
import {
  buildInteractiveHtmlDocument,
  collectRelativeAssetRefs,
  mimeForRelativeAsset,
  type HtmlInteractiveAsset,
  type HtmlRelativeAssetKind,
} from "./htmlInteractiveDocument";
import CodeBlock from "./CodeBlock";

/** 交互预览单个相对资源大小上限（对齐 dsh：4 MiB，超过则跳过，保留原始引用） */
const MAX_RELATIVE_ASSET_BYTES = 4 * 1024 * 1024;
/** 交互预览打包相对资源总大小上限（对齐 dsh：32 MiB） */
const MAX_RELATIVE_ASSETS_TOTAL_BYTES = 32 * 1024 * 1024;
/** UTF-8 字节分块编码大小（避免展开参数过多导致栈溢出） */
const HTML_PREVIEW_BASE64_CHUNK_BYTES = 0x8000;

function bytesToBase64(bytes: Uint8Array): string {
  let binary = "";
  for (let i = 0; i < bytes.length; i += HTML_PREVIEW_BASE64_CHUNK_BYTES) {
    binary += String.fromCharCode(
      ...bytes.subarray(i, i + HTML_PREVIEW_BASE64_CHUNK_BYTES),
    );
  }
  return btoa(binary);
}

/** 通过带鉴权头的 http 读取交互预览所需的一个相对资源 */
async function fetchRelativeAsset(
  assetPath: string,
  kind: HtmlRelativeAssetKind,
): Promise<{ base64: string; mime: string; bytes: number } | null> {
  try {
    const res = await http.get<Blob>(
      `/api/file/stream?path=${encodeURIComponent(assetPath)}`,
      { responseType: "blob" },
    );
    if (res.ok === false) return null;
    const blob = res.data as Blob;
    if (typeof blob.size === "number" && blob.size > MAX_RELATIVE_ASSET_BYTES) {
      return null;
    }
    const buffer = await blob.arrayBuffer();
    const bytes = typeof blob.size === "number" ? blob.size : buffer.byteLength;
    return {
      base64: bytesToBase64(new Uint8Array(buffer)),
      mime: mimeForRelativeAsset(kind, assetPath),
      bytes,
    };
  } catch (err) {
    // @ignore-catch — 单个资源读取失败时跳过该资源，页面其余部分照常展示
    handleClientError(err, {
      module: "components:chat:HtmlPreview",
      action: "loadRelativeAsset",
    });
    return null;
  }
}

interface HtmlPreviewProps {
  file: FilePreview;
}

export default function HtmlPreview({ file }: HtmlPreviewProps) {
  const { t } = useTranslation();
  const [interactive, setInteractive] = useState(false);
  const [sourceView, setSourceView] = useState(false);
  const [sourceText, setSourceText] = useState<string | null>(null);
  const [staticDoc, setStaticDoc] = useState<string | null>(null);
  const [interactiveDoc, setInteractiveDoc] = useState<string | null>(null);
  const [restrictions, setRestrictions] =
    useState<StaticHtmlRestrictions | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [interactiveError, setInteractiveError] = useState<string | null>(null);
  const [reloadTick, setReloadTick] = useState(0);

  const fetchSourceHtml = useCallback(async (): Promise<string> => {
    const blobRes = await http.get<Blob>(
      `/api/file/stream?path=${encodeURIComponent(file.path)}`,
      { responseType: "blob" },
    );
    if (blobRes.ok === false) {
      throw new Error(
        blobRes.error?.message || t("chat.fileLoadFailed", "文件加载失败"),
      );
    }
    return await (blobRes.data as Blob).text();
  }, [file.path, t]);

  useEffect(() => {
    let cancelled = false;
    setStaticDoc(null);
    setSourceText(null);
    setRestrictions(null);
    setError(null);

    async function load() {
      try {
        const source = await fetchSourceHtml();
        if (cancelled) return;
        setSourceText(source);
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
  }, [fetchSourceHtml, reloadTick]);

  // 交互预览：带鉴权读取源 HTML 与相对静态资源后打包为 srcDoc（不依赖直连 URL）
  useEffect(() => {
    if (!interactive) return;
    let cancelled = false;
    setInteractiveDoc(null);
    setInteractiveError(null);

    async function loadInteractive() {
      try {
        const source = await fetchSourceHtml();
        if (cancelled) return;
        const refs = collectRelativeAssetRefs(source, file.path);
        const loaded = new Map<
          string,
          { base64: string; mime: string; bytes: number } | null
        >();
        const assets: HtmlInteractiveAsset[] = [];
        let totalAssetBytes = 0;
        for (const ref of refs) {
          // 切换回静态预览或卸载后停止继续拉取剩余资源（对齐 dsh pack 取消语义）
          if (cancelled) return;
          const key = `${ref.kind}:${ref.filePath}`;
          let asset = loaded.get(key);
          if (asset === undefined) {
            asset = await fetchRelativeAsset(ref.filePath, ref.kind);
            loaded.set(key, asset);
          }
          if (cancelled) return;
          if (!asset) continue;
          if (totalAssetBytes + asset.bytes > MAX_RELATIVE_ASSETS_TOTAL_BYTES) {
            continue;
          }
          totalAssetBytes += asset.bytes;
          assets.push({
            kind: ref.kind,
            attr: ref.attr,
            reference: ref.reference,
            mime: asset.mime,
            base64: asset.base64,
          });
        }
        if (cancelled) return;
        setInteractiveDoc(buildInteractiveHtmlDocument(source, assets));
      } catch (err) {
        if (cancelled) return;
        handleClientError(err, {
          module: "components:chat:HtmlPreview",
          action: "loadInteractive",
        });
        setInteractiveError(err instanceof Error ? err.message : String(err));
      }
    }

    void loadInteractive();
    return () => {
      cancelled = true;
    };
  }, [interactive, fetchSourceHtml, file.path, reloadTick]);

  const errorPanel = (message: string) => (
    <div className="flex h-full items-center justify-center p-8">
      <div className="text-center">
        <p className="mb-2 text-sm text-red-500 dark:text-red-400">
          {t("chat.previewRenderFailed", "预览渲染失败")}
        </p>
        <p className="mb-3 break-all text-xs text-gray-400 dark:text-gray-500">
          {message}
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
  );

  const loadingPanel = (
    <div
      role="status"
      aria-live="polite"
      className="flex h-full items-center justify-center text-xs text-gray-400 dark:text-gray-500"
    >
      {t("common.loading", "加载中...")}
    </div>
  );

  const modeButtonClass = (active: boolean) =>
    `rounded px-2 py-0.5 transition-colors ${
      active
        ? "bg-blue-600 text-white"
        : "text-gray-600 hover:bg-gray-200 dark:text-gray-300 dark:hover:bg-gray-700"
    }`;

  const showStatic = () => {
    setInteractive(false);
    setSourceView(false);
  };
  const showInteractive = () => {
    setSourceView(false);
    setInteractive(true);
  };
  const showSource = () => {
    setInteractive(false);
    setSourceView(true);
  };

  return (
    <div className="flex h-full min-h-0 flex-col">
      <div className="flex shrink-0 items-center gap-1 border-b border-gray-200 bg-gray-50 px-3 py-1.5 text-xs dark:border-gray-700 dark:bg-gray-800">
        <button
          type="button"
          aria-pressed={!interactive && !sourceView}
          onClick={showStatic}
          className={modeButtonClass(!interactive && !sourceView)}
        >
          {t("chat.htmlStaticMode", "静态预览")}
        </button>
        <button
          type="button"
          aria-pressed={interactive && !sourceView}
          onClick={showInteractive}
          title={t(
            "chat.htmlInteractiveHint",
            "允许脚本与外链，在隔离沙箱中运行",
          )}
          className={modeButtonClass(interactive && !sourceView)}
        >
          {t("chat.htmlInteractiveMode", "交互预览")}
        </button>
        <button
          type="button"
          aria-pressed={sourceView}
          onClick={showSource}
          className={modeButtonClass(sourceView)}
        >
          {t("chat.htmlSourceMode", "源码")}
        </button>
      </div>
      {!interactive &&
        !sourceView &&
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
              onClick={showInteractive}
              className="shrink-0 rounded border border-amber-300 px-1.5 py-0.5 hover:bg-amber-100 dark:border-amber-800 dark:hover:bg-amber-900/40"
            >
              {t("chat.htmlSwitchInteractive", "切换到交互预览")}
            </button>
          </div>
        )}
      <div className="min-h-0 flex-1 bg-white dark:bg-gray-900">
        {sourceView ? (
          sourceText !== null ? (
            <div className="h-full overflow-auto p-2" data-testid="html-preview-source">
              <CodeBlock
                language="html"
                code={sourceText}
                showLineNumbers
                wrapToggle
                alwaysShowActions
                searchable
              />
            </div>
          ) : error ? (
            errorPanel(error)
          ) : (
            loadingPanel
          )
        ) : interactive ? (
          interactiveError ? (
            errorPanel(interactiveError)
          ) : interactiveDoc ? (
            <iframe
              key="html-interactive"
              title={file.name}
              srcDoc={interactiveDoc}
              sandbox="allow-scripts allow-forms allow-popups allow-modals"
              data-testid="html-preview-interactive"
              className="h-full w-full border-0"
            />
          ) : (
            loadingPanel
          )
        ) : error ? (
          errorPanel(error)
        ) : staticDoc ? (
          <iframe
            key="html-static"
            title={file.name}
            srcDoc={staticDoc}
            sandbox=""
            data-testid="html-preview-static"
            className="h-full w-full border-0"
          />
        ) : (
          loadingPanel
        )}
      </div>
    </div>
  );
}
