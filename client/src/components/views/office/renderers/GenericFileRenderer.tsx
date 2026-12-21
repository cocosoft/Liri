/**
 * GenericFileRenderer — 非 Office 文件的通用预览渲染器
 *
 * 复用 chat 文件面板的 FilePreviewContent（markdown / json / yaml / 代码 / 文本 /
 * 图片 / 音视频 / HTML / PDF / 不支持格式），与 chat 面板保持同一套渲染能力。
 */

import { useEffect, useState } from "react";
import { useTranslation } from "react-i18next";
import FilePreviewContent from "../../../ChatArea/FilePreviewContent";
import { buildFilePreview } from "../../../../stores/chat";
import type { FileInfo } from "../../../../stores/officeStore";
import type { FilePreview } from "../../../../types";

interface GenericFileRendererProps {
  file: FileInfo;
}

export function GenericFileRenderer({ file }: GenericFileRendererProps) {
  const { t } = useTranslation();
  const [preview, setPreview] = useState<FilePreview | null>(null);
  const [error, setError] = useState<string | null>(null);

  useEffect(() => {
    let cancelled = false;
    setPreview(null);
    setError(null);

    if (!file.path) {
      setError(t("office.previewPathMissing", "缺少文件路径，无法预览"));
      return;
    }

    buildFilePreview(file.path)
      .then((result) => {
        if (!cancelled) setPreview(result);
      })
      .catch((err) => {
        if (cancelled) return;
        setError(err instanceof Error ? err.message : String(err));
      });

    return () => {
      cancelled = true;
    };
  }, [file.path, file.name, t]);

  if (error) {
    return (
      <div className="flex h-full items-center justify-center p-6 text-center">
        <p className="text-sm text-red-500">{error}</p>
      </div>
    );
  }

  if (!preview) {
    return (
      <div className="flex h-full items-center justify-center">
        <span className="text-sm text-gray-400 animate-pulse">
          {t("common.loading", "加载中...")}
        </span>
      </div>
    );
  }

  return <FilePreviewContent file={preview} onClose={() => {}} hideHeader />;
}
