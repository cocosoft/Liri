/**
 * OfficePreview — 聊天文件面板的 Office 预览适配器
 *
 * 与办公模块共用同一套 Docx / Xlsx / Pptx 渲染器（懒加载），
 * 通过 source.loadBytes 按绝对路径从 /api/file/stream 读取二进制；
 * 传入 source 后渲染器不读写办公模块的预览缓存与预览状态。
 */

import { lazy, Suspense, useMemo } from "react";
import { useTranslation } from "react-i18next";
import { http } from "../../services/httpClient";
import type { FilePreview } from "../../types";
import type { FileInfo } from "../../stores/officeStore";
import { resolveDocBlob } from "../views/office/renderers/officeBlob";
import type { OfficeRendererSource } from "../views/office/renderers/officeRendererSource";
import { LEGACY_OFFICE_EXTENSIONS } from "../views/office/officeLegacy";

const DocxRenderer = lazy(() =>
  import("../views/office/renderers/DocxRenderer").then((m) => ({
    default: m.DocxRenderer,
  })),
);
const XlsxRenderer = lazy(() =>
  import("../views/office/renderers/XlsxRenderer").then((m) => ({
    default: m.XlsxRenderer,
  })),
);
const PptxRenderer = lazy(() =>
  import("../views/office/renderers/PptxRenderer").then((m) => ({
    default: m.PptxRenderer,
  })),
);

interface OfficePreviewProps {
  file: FilePreview;
}

export default function OfficePreview({ file }: OfficePreviewProps) {
  const { t } = useTranslation();

  const renderFile = useMemo<FileInfo>(
    () => ({
      id: file.path || file.name,
      name: file.name,
      size: file.size ?? 0,
      // 聊天来源不做办公预览缓存，mtime 仅作为占位保持类型一致
      mtime: 0,
      path: file.path,
    }),
    [file.path, file.name, file.size],
  );

  const source = useMemo<OfficeRendererSource>(
    () => ({
      loadBytes: async () => {
        const res = await http.get<Blob>(
          `/api/file/stream?path=${encodeURIComponent(file.path)}`,
          { responseType: "blob" },
        );
        const blob = await resolveDocBlob(
          res,
          t("chat.fileLoadFailed", "文件加载失败"),
        );
        return blob.arrayBuffer();
      },
    }),
    [file.path, t],
  );

  const legacyExt =
    (file.name || file.path).split(".").pop()?.toLowerCase() ?? "";
  if (LEGACY_OFFICE_EXTENSIONS.has(legacyExt)) {
    return (
      <div className="flex flex-1 items-center justify-center p-8 text-center">
        <p className="text-sm text-gray-500 dark:text-gray-400">
          {t("chat.legacyOfficeFormat", {
            ext: legacyExt,
            defaultValue:
              "旧版 Office 格式（{{ext}}）无法内联预览，请另存为 .docx/.pptx 后再试",
          })}
        </p>
      </div>
    );
  }

  return (
    <div className="min-h-0 flex-1">
      <Suspense
        fallback={
          <div
            role="status"
            className="flex h-full items-center justify-center text-xs text-gray-400"
          >
            {t("common.loading", "加载中...")}
          </div>
        }
      >
        {file.type === "docx" ? (
          <DocxRenderer file={renderFile} source={source} />
        ) : file.type === "xlsx" ? (
          <XlsxRenderer file={renderFile} source={source} />
        ) : (
          <PptxRenderer file={renderFile} source={source} />
        )}
      </Suspense>
    </div>
  );
}
