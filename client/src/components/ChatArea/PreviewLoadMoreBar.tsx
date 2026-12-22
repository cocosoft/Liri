/**
 * 大文件预览底部「加载更多」条（配合 usePreviewPaging 使用）。
 */

import { useTranslation } from "react-i18next";

interface PreviewLoadMoreBarProps {
  loading: boolean;
  failed: boolean;
  onLoadMore: () => void;
}

export default function PreviewLoadMoreBar({
  loading,
  failed,
  onLoadMore,
}: PreviewLoadMoreBarProps) {
  const { t } = useTranslation();
  return (
    <div className="flex shrink-0 items-center justify-between gap-2 border-t border-gray-200 bg-gray-50 px-4 py-2 text-xs dark:border-gray-700 dark:bg-gray-900">
      <span
        data-testid="preview-load-more-hint"
        className={failed ? "text-red-500" : "text-gray-500 dark:text-gray-400"}
      >
        {failed
          ? t("chat.previewLoadMoreFailed", "加载更多失败，请重试")
          : t("chat.previewLoadMoreHint", "已加载部分内容")}
      </span>
      <button
        type="button"
        data-testid="preview-load-more"
        onClick={onLoadMore}
        disabled={loading}
        className="rounded border border-gray-300 px-2 py-0.5 text-gray-600 hover:bg-gray-100 disabled:opacity-50 dark:border-gray-600 dark:text-gray-300 dark:hover:bg-gray-800"
      >
        {loading
          ? t("common.loading", "加载中...")
          : t("chat.previewLoadMore", "加载更多")}
      </button>
    </div>
  );
}
