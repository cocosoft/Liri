/**
 * Office 高保真「打印视图」（2026-12-25，阶段 1 边界补齐）
 * 直接内联服务端生成的打印用 PDF（与打印同源），用于查看真实打印效果；
 * 不替代三件套预览与锚点定位。引擎缺失/转换失败时如实展示错误并可重试。
 */
import { useEffect, useState } from "react";
import { useTranslation } from "react-i18next";
import { officeApi } from "../../../services/officeApi";
import { handleClientError } from "../../../utils/handleError";

export interface OfficePrintViewProps {
  fileName: string;
}

export function OfficePrintView({ fileName }: OfficePrintViewProps) {
  const { t } = useTranslation();
  const [blobUrl, setBlobUrl] = useState<string | null>(null);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);
  const [reloadTick, setReloadTick] = useState(0);

  useEffect(() => {
    let cancelled = false;
    let createdUrl: string | null = null;
    setLoading(true);
    setError(null);
    setBlobUrl(null);

    (async () => {
      try {
        const res = await officeApi.printDoc(fileName);
        if (cancelled) return;
        if (!res.ok) {
          throw new Error(
            res.error?.message ??
              t("office.printViewFailed", "打印视图加载失败"),
          );
        }
        const blob = res.data;
        if (!(blob instanceof Blob) || blob.size === 0) {
          throw new Error(t("office.printViewFailed", "打印视图加载失败"));
        }
        createdUrl = URL.createObjectURL(blob);
        setBlobUrl(createdUrl);
        setLoading(false);
      } catch (err) {
        if (cancelled) return;
        handleClientError(err, {
          module: "views:office:OfficePrintView",
          action: "loadPrintView",
        });
        setError(
          err instanceof Error
            ? err.message
            : t("office.printViewFailed", "打印视图加载失败"),
        );
        setLoading(false);
      }
    })();

    return () => {
      cancelled = true;
      if (createdUrl) URL.revokeObjectURL(createdUrl);
    };
  }, [fileName, reloadTick, t]);

  if (loading) {
    return (
      <div
        data-testid="print-view-loading"
        className="h-full flex items-center justify-center text-sm text-gray-500 dark:text-gray-400"
      >
        {t("office.printViewLoading", "生成打印视图…")}
      </div>
    );
  }

  if (error) {
    return (
      <div
        data-testid="print-view-error"
        role="alert"
        className="h-full flex flex-col items-center justify-center gap-3 px-6 text-center"
      >
        <p className="text-sm text-red-600 dark:text-red-400">{error}</p>
        <button
          type="button"
          data-testid="print-view-retry"
          onClick={() => setReloadTick((value) => value + 1)}
          className="rounded border border-gray-300 px-3 py-1 text-xs text-gray-700 hover:bg-gray-100 dark:border-gray-600 dark:text-gray-200 dark:hover:bg-gray-700"
        >
          {t("office.printViewRetry", "重试")}
        </button>
      </div>
    );
  }

  return (
    <iframe
      data-testid="print-view-frame"
      title={t("office.printView", "打印视图")}
      src={blobUrl ?? undefined}
      className="h-full w-full border-0 bg-white"
    />
  );
}
