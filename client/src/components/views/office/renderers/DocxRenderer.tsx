/**
 * DocxRenderer — .docx 懒加载渲染器
 * mammoth 将 .docx 转为 HTML，DOMPurify 清洗后以「纸张」容器排版渲染：
 * - A4 视觉纸张（白底 + 阴影 + 灰底背景），保留原始文档颜色（不再整页反色）
 * - 标题 1–6 / 引用 / 列表 / 表格 / 图片自适应样式由 .office-docx-body 统一提供
 */

import { useEffect, useState } from "react";
import { useTranslation } from "react-i18next";
import mammoth from "mammoth";
import { useOfficeStore, type FileInfo } from "../../../../stores/officeStore";
import { officeApi } from "../../../../services/officeApi";
import { sanitizeDocHtml } from "./purifyConfig";
import { resolveDocBlob } from "./officeBlob";
import { handleClientError } from "../../../../utils/handleError";

interface DocxRendererProps {
  file: FileInfo;
}

/** 标题/引用样式映射（Word 样式名 → 语义 HTML） */
const DOCX_STYLE_MAP = [
  "p[style-name='Heading 1'] => h1:fresh",
  "p[style-name='Heading 2'] => h2:fresh",
  "p[style-name='Heading 3'] => h3:fresh",
  "p[style-name='Heading 4'] => h4:fresh",
  "p[style-name='Heading 5'] => h5:fresh",
  "p[style-name='Heading 6'] => h6:fresh",
  "p[style-name='Quote'] => blockquote:fresh",
  "p[style-name='Intense Quote'] => blockquote:fresh",
];

export function DocxRenderer({ file }: DocxRendererProps) {
  const { t } = useTranslation();
  const { previewCache, addToCache, setPreviewState } = useOfficeStore();
  const [html, setHtml] = useState<string | null>(null);
  const [loading, setLoading] = useState(true);

  useEffect(() => {
    let cancelled = false;
    setHtml(null);
    setLoading(true);
    setPreviewState("loading");

    async function load() {
      const cached = previewCache[file.id];
      if (cached && cached.mtime === file.mtime) {
        if (cancelled) return;
        setHtml(cached.html);
        setLoading(false);
        setPreviewState("success");
        return;
      }

      try {
        const blob = await resolveDocBlob(
          await officeApi.downloadDoc(file.name),
          t("office.docxLoadFailed", "文档加载失败"),
        );
        const arrayBuffer = await blob.arrayBuffer();
        if (cancelled) return;

        const result = await mammoth.convertToHtml(
          { arrayBuffer },
          {
            styleMap: DOCX_STYLE_MAP,
            // 图片内联为 data URI，避免 blob URL 生命周期问题
            convertImage: mammoth.images.imgElement((image) =>
              image.read("base64").then((base64) => ({
                src: `data:${image.contentType};base64,${base64}`,
              })),
            ),
          },
        );
        if (cancelled) return;

        const sanitized = sanitizeDocHtml(result.value);
        setHtml(sanitized);
        addToCache(file.id, sanitized, file.mtime);
        setPreviewState("success");
      } catch (err) {
        if (cancelled) return;
        handleClientError(err, {
          module: "views:office:DocxRenderer",
          action: "render",
        });
        setPreviewState(
          "error",
          err instanceof Error
            ? err.message
            : t("office.docxLoadFailed", "文档加载失败"),
        );
      } finally {
        if (!cancelled) setLoading(false);
      }
    }

    void load();
    return () => {
      cancelled = true;
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [file.id, file.name, file.mtime]);

  if (loading) {
    return (
      <div
        role="status"
        className="flex items-center justify-center h-full text-gray-400"
      >
        {t("common.loading", "加载中...")}
      </div>
    );
  }

  if (!html) {
    return (
      <div className="flex items-center justify-center h-full text-gray-400">
        {t("office.docxRenderFailed", "无法渲染文档内容")}
      </div>
    );
  }

  return (
    <div
      className="h-full overflow-auto office-preview-scroll bg-gray-100 dark:bg-neutral-900"
      data-testid="docx-preview-scroll"
    >
      <div className="flex min-h-full justify-center px-4 py-5 md:px-6 md:py-6">
        <article
          className="office-docx-paper w-full max-w-[820px] min-h-[960px] rounded-sm bg-white px-8 py-10 text-gray-900 md:px-14 md:py-14"
          data-testid="docx-paper"
        >
          <div
            className="office-docx-body"
            dangerouslySetInnerHTML={{ __html: html }}
          />
        </article>
      </div>
    </div>
  );
}
