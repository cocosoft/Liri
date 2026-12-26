/**
 * CompareImage — 媒体工作台图片对比面板单项
 */
import { useTranslation } from "react-i18next";
import type { GalleryItem } from "../../../stores/mediaStore";
import { extractFileName } from "./mediaUtils";

export default function CompareImage({
  item,
  isDark,
}: {
  item: GalleryItem | undefined;
  isDark: boolean;
}) {
  const { t } = useTranslation();
  if (!item) {
    return (
      <div
        className={`flex aspect-square items-center justify-center rounded-lg border ${
          isDark ? "border-gray-700 bg-gray-800" : "border-gray-200 bg-gray-100"
        }`}
      >
        <span className="text-xs text-gray-400">{t("media.notSelected")}</span>
      </div>
    );
  }

  return (
    <div className="flex flex-col gap-1">
      <div className="overflow-hidden rounded-lg border border-gray-200 dark:border-gray-700">
        <img
          src={item.url}
          alt={item.alt || ""}
          className="w-full object-contain"
          loading="lazy"
        />
      </div>
      <p
        className="truncate text-[10px] text-gray-500 dark:text-gray-400"
        title={extractFileName(item.url)}
      >
        {extractFileName(item.url)}
      </p>
      {item.width && item.height && (
        <p className="text-[10px] text-gray-400">
          {item.width}×{item.height}
        </p>
      )}
    </div>
  );
}
