import React, { useCallback, useRef, useState } from "react";
import type { TFunction } from "i18next";
import { imageService } from "../../services/imageService";
import { readFileAsBase64 } from "../../utils/format";
import { handleClientError } from "../../utils/handleError";
import { toastWarning } from "../../stores/toastStore";
import type { AttachedImage } from "../../types";
import type { FileAttachmentBarHandle } from "./FileAttachmentBar";

export interface FileAttachment {
  name: string;
  size: number;
  data: string;
}

/** 图片上传状态 */
export interface ImageItem {
  /** #14 修复：唯一 id（缩略图 key/上传状态定位用），原用数组索引 key={idx}，
   *  删除中间项后状态错位 */
  id: string;
  /** 本地 File 对象 */
  file: File;
  /** 本地 blob URL（缩略图） */
  previewUrl: string;
  /** 上传状态 */
  status: "pending" | "uploading" | "done" | "error";
  /** 上传进度 0-100 */
  progress: number;
  /** 上传完成后的结果 */
  result?: AttachedImage;
}

const MAX_IMAGE_SIZE = 10 * 1024 * 1024; // 10MB
const MAX_IMAGES_PER_MESSAGE = 20;
const MAX_CONCURRENT_UPLOADS = 3;
export const MAX_VISIBLE_THUMBNAILS = 5;

/** 判断是否为图片文件 */
export function isImageFile(file: File): boolean {
  return file.type.startsWith("image/");
}

interface UseChatInputAttachmentsOptions {
  t: TFunction;
  setInput: (value: string) => void;
  fileBarRef: React.RefObject<FileAttachmentBarHandle | null>;
}

export function useChatInputAttachments({
  t,
  setInput,
  fileBarRef,
}: UseChatInputAttachmentsOptions) {
  const [attachments, setAttachments] = useState<FileAttachment[]>([]);
  const [imageItems, setImageItems] = useState<ImageItem[]>([]);
  /** D7：识图翻译——正在 OCR 的图片 id（单并发，按钮转 loading） */
  const [translatingId, setTranslatingId] = useState<string | null>(null);
  const [isImageDragOver, setIsImageDragOver] = useState(false);
  // R1 修复：超过 MAX_VISIBLE_THUMBNAILS 时点击 +N 展开全部缩略图（隐藏图片才有移除入口）
  const [showAllThumbnails, setShowAllThumbnails] = useState(false);
  const imageInputRef = useRef<HTMLInputElement>(null);
  /** L1 修复：进行中的图片上传 Promise（key=图片 id），发送时等待其完成 */
  const inflightUploadsRef = useRef<Map<string, Promise<AttachedImage | null>>>(
    new Map(),
  );

  /**
   * 上传指定图片列表（并发上限 MAX_CONCURRENT_UPLOADS），状态按 item.id 更新。
   * 相同 id 已在途时复用既有 Promise，避免重复上传（L1 修复配套）。
   */
  const uploadImageItems = useCallback(
    async (items: ImageItem[]): Promise<AttachedImage[]> => {
      const pending = items.filter((item) => item.status === "pending");
      if (pending.length === 0) return [];

      const uploaded: AttachedImage[] = [];
      const total = pending.length;

      for (let i = 0; i < total; i += MAX_CONCURRENT_UPLOADS) {
        const batch = pending.slice(i, i + MAX_CONCURRENT_UPLOADS);
        const results = await Promise.allSettled(
          batch.map((item) => {
            // 已在途：复用既有 promise
            const inflight = inflightUploadsRef.current.get(item.id);
            if (inflight) return inflight;

            const p = (async (): Promise<AttachedImage | null> => {
              // #14 修复：用 item.id 定位（原 p.file === item.file，同一 File 重复
              // 添加时两个条目互相覆盖状态）
              setImageItems((prev) =>
                prev.map((p) =>
                  p.id === item.id
                    ? { ...p, status: "uploading" as const, progress: 0 }
                    : p,
                ),
              );
              try {
                const result = await imageService.upload(item.file, (pct) => {
                  setImageItems((prev) =>
                    prev.map((p) =>
                      p.id === item.id ? { ...p, progress: pct } : p,
                    ),
                  );
                });
                setImageItems((prev) =>
                  prev.map((p) =>
                    p.id === item.id
                      ? {
                          ...p,
                          status: "done" as const,
                          progress: 100,
                          result: {
                            ...result,
                            filename: item.file.name,
                            size: item.file.size,
                          },
                        }
                      : p,
                  ),
                );
                return {
                  ...result,
                  filename: item.file.name,
                  size: item.file.size,
                };
              } catch (e) {
                handleClientError(e, {
                  module: "components:chat:ChatInput",
                  action: "uploadImages",
                });
                setImageItems((prev) =>
                  prev.map((p) =>
                    p.id === item.id ? { ...p, status: "error" as const } : p,
                  ),
                );
                return null;
              }
            })();
            inflightUploadsRef.current.set(item.id, p);
            void p.finally(() => inflightUploadsRef.current.delete(item.id));
            return p;
          }),
        );
        for (const r of results) {
          if (r.status === "fulfilled" && r.value) {
            uploaded.push(r.value);
          }
        }
      }
      return uploaded;
    },
    [],
  );

  /**
   * 处理图片文件选择：过滤非图片文件，检查大小和数量限制
   */
  const handleImageFiles = useCallback(
    (files: FileList | File[]) => {
      const imageFiles = Array.from(files).filter(isImageFile);
      if (imageFiles.length === 0) return;

      const oversized = imageFiles.find((f) => f.size > MAX_IMAGE_SIZE);
      if (oversized) {
        toastWarning(
          t("chat.imageTooLarge", { name: oversized.name, max: "10MB" }),
        );
        return;
      }

      const available = MAX_IMAGES_PER_MESSAGE - imageItems.length;
      if (available <= 0) return;

      const toAdd: ImageItem[] = imageFiles.slice(0, available).map((file) => ({
        // #14 修复：唯一 id（file.name+size+时间戳），避免同 File 重复添加 key 冲突
        id: `${file.name}-${file.size}-${Date.now()}-${Math.random()
          .toString(36)
          .slice(2)}`,
        file,
        previewUrl: URL.createObjectURL(file),
        status: "pending" as const,
        progress: 0,
      }));

      setImageItems((prev) => [...prev, ...toAdd]);
      // L1 修复：选中图片后立即上传（status → done），使"译"按钮（识图翻译）在正常流程可达
      void uploadImageItems(toAdd);
    },
    [t, imageItems, uploadImageItems],
  );

  /** #14 修复：移除单张图片（按唯一 id 定位，原按数组索引删除中间项后错位） */
  const handleRemoveImage = useCallback((id: string) => {
    setImageItems((prev) => {
      const item = prev.find((p) => p.id === id);
      if (item) URL.revokeObjectURL(item.previewUrl);
      return prev.filter((p) => p.id !== id);
    });
  }, []);

  /**
   * 识图翻译（D7）：对已上传图片做 OCR 提取文字，再填入翻译提示词。
   * 用户确认后按普通消息发送；图片附件保留，模型可对照原图。
   */
  const handleTranslateImage = useCallback(
    async (item: ImageItem) => {
      if (item.status !== "done" || !item.result?.path) return;
      setTranslatingId(item.id);
      try {
        const res = await imageService.analyze(item.result.path, "ocr");
        const ocrText = res.text?.trim();
        if (!ocrText) {
          toastWarning(t("translate.ocrFailed"));
          return;
        }
        setInput(`${t("translate.slashPrompt")}${ocrText}`);
      } catch (e) {
        handleClientError(e, {
          module: "components:chat:ChatInput",
          action: "ocr-translate-image",
        });
      } finally {
        setTranslatingId(null);
      }
    },
    // N-31（2026-09-20）：补 `setInput` —— 函数体内使用了它（`:439`），
    // 原依赖数组只有 `[t]`（预存告警）。
    [t, setInput],
  );

  /**
   * 处理非图片文件：读取为 base64 后加入附件列表
   */
  const handleFileAttachments = useCallback(
    async (files: File[]) => {
      const CHAT_INPUT_ATTACHMENT_MAX_FILE_SIZE = 20 * 1024 * 1024;
      const newAttachments: FileAttachment[] = [];

      for (const file of files) {
        if (file.size > CHAT_INPUT_ATTACHMENT_MAX_FILE_SIZE) {
          toastWarning(
            t("chat.fileTooLarge", { name: file.name, max: "20MB" }),
          );
          continue;
        }
        try {
          const data = await readFileAsBase64(file);
          newAttachments.push({ name: file.name, size: file.size, data });
        } catch (e) {
          handleClientError(e, {
            module: "components:chat:ChatInput",
            action: "handleFileAttachments",
          });
          toastWarning(t("chat.fileReadFailed", { name: file.name }));
        }
      }

      if (newAttachments.length > 0) {
        setAttachments((prev) => [...prev, ...newAttachments]);
      }
    },
    [t],
  );

  /** 粘贴图片+文件处理 */
  const handlePaste = useCallback(
    (e: React.ClipboardEvent) => {
      const items = e.clipboardData?.items;
      if (!items) return;

      const imageFiles: File[] = [];
      const otherFiles: File[] = [];

      for (let i = 0; i < items.length; i++) {
        const item = items[i];
        if (item.kind !== "file") continue;

        try {
          const file = item.getAsFile();
          if (!file) continue;

          if (isImageFile(file)) {
            imageFiles.push(file);
          } else {
            otherFiles.push(file);
          }
        } catch (e) {
          handleClientError(e, {
            module: "components:chat:ChatInput",
            action: "handlePaste",
          });
          // NotAllowedError: 非 HTTPS 环境剪贴板权限不足，弹出文件选择作为回退
          (e as Event).preventDefault();
          fileBarRef.current?.triggerFileInput();
          return;
        }
      }

      if (imageFiles.length > 0) {
        e.preventDefault();
        handleImageFiles(imageFiles);
      }
      if (otherFiles.length > 0) {
        e.preventDefault();
        handleFileAttachments(otherFiles);
      }
    },
    [handleImageFiles, handleFileAttachments, fileBarRef],
  );

  /** 拖入文件（图片+文件）统一处理 */
  const handleDragOver = useCallback((e: React.DragEvent) => {
    e.preventDefault();
    e.stopPropagation();
    setIsImageDragOver(true);
  }, []);

  const handleDragLeave = useCallback((e: React.DragEvent) => {
    e.preventDefault();
    e.stopPropagation();
    setIsImageDragOver(false);
  }, []);

  const handleDrop = useCallback(
    (e: React.DragEvent) => {
      e.preventDefault();
      e.stopPropagation();
      setIsImageDragOver(false);
      if (e.dataTransfer?.files) {
        const allFiles = Array.from(e.dataTransfer.files);
        const imgFiles = allFiles.filter(isImageFile);
        const otherFiles = allFiles.filter((f) => !isImageFile(f));

        if (imgFiles.length > 0) handleImageFiles(imgFiles);
        if (otherFiles.length > 0) handleFileAttachments(otherFiles);
      }
    },
    [handleImageFiles, handleFileAttachments],
  );

  /**
   * 发送前收集所有图片附件（L1 修复：图片选中即已上传 done，此处只收集与兜底）：
   * 1) 已 done 的取 result；2) 在途（uploading）等待完成；3) 仍 pending 的补齐上传。
   */
  const uploadImages = useCallback(async (): Promise<AttachedImage[]> => {
    const doneResults: AttachedImage[] = [];

    for (const item of imageItems) {
      if (item.status === "done" && item.result) {
        doneResults.push(item.result);
      }
    }

    const inflight = Array.from(inflightUploadsRef.current.values());
    for (const p of inflight) {
      const r = await p.catch(() => null);
      if (r) doneResults.push(r);
    }

    const pendingItems = imageItems.filter((item) => item.status === "pending");
    if (pendingItems.length > 0) {
      const newly = await uploadImageItems(pendingItems);
      doneResults.push(...newly);
    }

    return doneResults;
  }, [imageItems, uploadImageItems]);

  return {
    attachments,
    setAttachments,
    imageItems,
    setImageItems,
    translatingId,
    isImageDragOver,
    showAllThumbnails,
    setShowAllThumbnails,
    imageInputRef,
    uploadImageItems,
    handleImageFiles,
    handleRemoveImage,
    handleTranslateImage,
    handleFileAttachments,
    handlePaste,
    handleDragOver,
    handleDragLeave,
    handleDrop,
    uploadImages,
  };
}
