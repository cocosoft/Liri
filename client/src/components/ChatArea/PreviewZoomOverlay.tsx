/**
 * 预览缩放浮层（聊天文件面板 PDF / 图片使用，对标 dsh ZoomControls）
 *
 * 办公模块有外层缩放工具栏；聊天文件面板没有工具栏，因此在预览右下角
 * 提供紧凑的「缩小 / 当前百分比（复位适应宽度） / 放大」控制。
 */
import { useTranslation } from "react-i18next";
import { PREVIEW_ZOOM_MAX, PREVIEW_ZOOM_MIN } from "../../stores/officeStore";

const ZOOM_STEP = 10;

interface PreviewZoomOverlayProps {
  zoom: number;
  onZoomChange: (zoom: number) => void;
  testIdPrefix?: string;
}

export default function PreviewZoomOverlay({
  zoom,
  onZoomChange,
  testIdPrefix = "preview-zoom",
}: PreviewZoomOverlayProps) {
  const { t } = useTranslation();
  const clamp = (value: number) =>
    Math.max(PREVIEW_ZOOM_MIN, Math.min(PREVIEW_ZOOM_MAX, value));
  const buttonClass =
    "flex h-6 min-w-6 items-center justify-center rounded px-1.5 text-xs text-gray-600 transition-colors hover:bg-gray-200 disabled:cursor-not-allowed disabled:opacity-40 dark:text-gray-300 dark:hover:bg-gray-700";
  const outLabel = t("office.zoomOut", "缩小");
  const inLabel = t("office.zoomIn", "放大");
  const fitLabel = t("office.zoomFit", "适应宽度");

  return (
    <div
      role="toolbar"
      aria-label={t("office.zoomControls", "缩放")}
      data-testid={`${testIdPrefix}-overlay`}
      className="absolute bottom-3 right-3 z-10 flex items-center gap-0.5 rounded-lg border border-gray-200 bg-white/95 px-1 py-0.5 shadow-md backdrop-blur dark:border-gray-700 dark:bg-gray-800/95"
    >
      <button
        type="button"
        data-testid={`${testIdPrefix}-out`}
        onClick={() => onZoomChange(clamp(zoom - ZOOM_STEP))}
        disabled={zoom <= PREVIEW_ZOOM_MIN}
        aria-label={outLabel}
        title={outLabel}
        className={buttonClass}
      >
        −
      </button>
      <button
        type="button"
        data-testid={`${testIdPrefix}-reset`}
        onClick={() => onZoomChange(100)}
        aria-label={fitLabel}
        title={fitLabel}
        className={`${buttonClass} min-w-[3rem]`}
      >
        {zoom}%
      </button>
      <button
        type="button"
        data-testid={`${testIdPrefix}-in`}
        onClick={() => onZoomChange(clamp(zoom + ZOOM_STEP))}
        disabled={zoom >= PREVIEW_ZOOM_MAX}
        aria-label={inLabel}
        title={inLabel}
        className={buttonClass}
      >
        +
      </button>
    </div>
  );
}
