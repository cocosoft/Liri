/**
 * ContextMenu — 媒体工作台右键菜单（从 MediaPage 抽出以控制文件行数）
 */
import { useTranslation } from "react-i18next";
import type { GalleryItem } from "../../../stores/mediaStore";

function MenuItem({
  label,
  icon,
  onClick,
  danger,
}: {
  label: string;
  icon: string;
  onClick: () => void;
  danger?: boolean;
}) {
  return (
    <button
      onClick={onClick}
      className={`flex w-full items-center gap-2 px-3 py-1.5 text-left text-xs hover:bg-blue-50 dark:hover:bg-blue-900/20 ${
        danger ? "text-red-500" : ""
      }`}
    >
      <span>{icon}</span>
      <span>{label}</span>
    </button>
  );
}

export default function ContextMenu({
  item,
  x,
  y,
  isDark,
  onAction,
}: {
  item: GalleryItem;
  x: number;
  y: number;
  isDark: boolean;
  onAction: (action: string) => void;
}) {
  const { t } = useTranslation();
  const isImage = item.type === "image";

  return (
    <div
      className="fixed z-50 rounded-lg border py-1 shadow-xl"
      style={{ left: x, top: y }}
      onClick={(e) => e.stopPropagation()}
    >
      <div
        className={
          isDark
            ? "border-gray-600 bg-gray-700 text-gray-200"
            : "border-gray-200 bg-white text-gray-700"
        }
      >
        {isImage && (
          <>
            <MenuItem
              label={t("media.editImageMenu")}
              icon="✏️"
              onClick={() => onAction("edit")}
            />
            <MenuItem
              label={t("media.imageToVideo")}
              icon="🎬"
              onClick={() => onAction("generate-video")}
            />
          </>
        )}
        <MenuItem
          label={t("common.download")}
          icon="⬇️"
          onClick={() => onAction("download")}
        />
        <MenuItem
          label={t("media.copyPath")}
          icon="📋"
          onClick={() => onAction("copy-path")}
        />
        {!isImage && (
          <MenuItem
            label={t("media.extractAudio")}
            icon="🎵"
            onClick={() => onAction("extract-audio")}
          />
        )}
        <div className="my-1 border-t border-gray-200 dark:border-gray-600" />
        <MenuItem
          label={t("common.delete")}
          icon="🗑️"
          danger
          onClick={() => onAction("delete")}
        />
      </div>
    </div>
  );
}
