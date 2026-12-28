import React from "react";
import { useTranslation } from "react-i18next";
import FileAttachmentBar, {
  type FileAttachmentBarHandle,
} from "./FileAttachmentBar";
import {
  MAX_VISIBLE_THUMBNAILS,
  type FileAttachment,
  type ImageItem,
} from "./useChatInputAttachments";

interface ChatInputAttachmentsProps {
  imageItems: ImageItem[];
  showAllThumbnails: boolean;
  onToggleShowAll: () => void;
  translatingId: string | null;
  onTranslateImage: (item: ImageItem) => void | Promise<void>;
  onRemoveImage: (id: string) => void;
  isImageDragOver: boolean;
  attachments: FileAttachment[];
  onAttachmentsChange: (attachments: FileAttachment[]) => void;
  fileBarRef: React.RefObject<FileAttachmentBarHandle | null>;
  disabled: boolean;
}

/** 图片缩略图 / 拖入覆盖层 / 文件附件栏 */
export default function ChatInputAttachments({
  imageItems,
  showAllThumbnails,
  onToggleShowAll,
  translatingId,
  onTranslateImage,
  onRemoveImage,
  isImageDragOver,
  attachments,
  onAttachmentsChange,
  fileBarRef,
  disabled,
}: ChatInputAttachmentsProps) {
  const { t } = useTranslation();

  return (
    <>
      {/* 图片缩略图预览条 */}
      {imageItems.length > 0 && (
        <div className="mb-2 flex items-center gap-2 flex-wrap">
          {/* R1 修复：showAllThumbnails 展开时显示全部（隐藏图片也可移除） */}
          {imageItems
            .slice(
              0,
              showAllThumbnails ? imageItems.length : MAX_VISIBLE_THUMBNAILS,
            )
            .map((item) => (
              <div
                // #14 修复：key 用唯一 id（原 key={idx}，删除中间项后状态错位）
                key={item.id}
                className="relative group w-16 h-16 rounded-lg overflow-hidden border border-gray-200 dark:border-gray-600 flex-shrink-0"
              >
                <img
                  src={item.previewUrl}
                  alt={item.file.name}
                  className="w-full h-full object-cover"
                />
                {item.status === "uploading" && (
                  <div className="absolute inset-0 bg-black/40 flex items-center justify-center">
                    <div className="w-8 h-8 border-2 border-white border-t-transparent rounded-full animate-spin" />
                  </div>
                )}
                {item.status === "error" && (
                  <div className="absolute inset-0 bg-red-500/40 flex items-center justify-center text-white text-xs">
                    !
                  </div>
                )}
                {/* D7：识图翻译——已上传图片悬停时出现，OCR 后填入翻译提示词 */}
                {item.status === "done" && (
                  <button
                    type="button"
                    onClick={() => void onTranslateImage(item)}
                    disabled={translatingId === item.id}
                    className="absolute bottom-0.5 left-0.5 h-5 px-1.5 bg-black/60 text-white rounded text-[10px] leading-none opacity-0 group-hover:opacity-100 focus-visible:opacity-100 transition-opacity hover:bg-black/80 disabled:opacity-100"
                    title={t("translate.title")}
                    aria-label={t("translate.title")}
                  >
                    {translatingId === item.id ? "..." : t("translate.title")}
                  </button>
                )}
                <button
                  onClick={() => onRemoveImage(item.id)}
                  className="absolute top-0.5 right-0.5 w-5 h-5 bg-black/60 text-white rounded-full flex items-center justify-center opacity-0 group-hover:opacity-100 focus-visible:opacity-100 transition-opacity text-xs hover:bg-black/80"
                  title={t("chat.removeImage")}
                  aria-label={t("chat.removeImage")}
                >
                  ×
                </button>
              </div>
            ))}
          {/* R1 修复：+N 由纯 div 改为按钮，点击展开/收起全部缩略图 */}
          {imageItems.length > MAX_VISIBLE_THUMBNAILS && (
            <button
              type="button"
              onClick={onToggleShowAll}
              className="w-16 h-16 rounded-lg border border-gray-200 dark:border-gray-600 flex items-center justify-center text-sm text-gray-500 dark:text-gray-400 flex-shrink-0 hover:border-blue-400 hover:text-blue-500 transition-colors cursor-pointer"
              title={
                showAllThumbnails
                  ? t("chat.collapse")
                  : t("chat.expandAllImages")
              }
            >
              {showAllThumbnails
                ? t("chat.collapse")
                : `+${imageItems.length - MAX_VISIBLE_THUMBNAILS}`}
            </button>
          )}
        </div>
      )}

      {/* 拖入覆盖层 */}
      {isImageDragOver && (
        <div className="mb-2 p-4 border-2 border-dashed border-blue-400 dark:border-blue-500 rounded-lg bg-blue-50 dark:bg-blue-900/20 text-center text-sm text-blue-600 dark:text-blue-400">
          {t("chat.dropImageHere")}
        </div>
      )}

      {/* 文件附件栏 */}
      <FileAttachmentBar
        ref={fileBarRef}
        attachments={attachments}
        onAttachmentsChange={onAttachmentsChange}
        disabled={disabled}
      />
    </>
  );
}
