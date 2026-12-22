/**
 * DocxRenderer — .docx 懒加载渲染器
 * mammoth 将 .docx 转为 HTML，DOMPurify 清洗后以「纸张」容器排版渲染：
 * - A4 视觉纸张（白底 + 阴影 + 灰底背景），保留原始文档颜色（不再整页反色）
 * - 标题 1–6 / 引用 / 列表 / 表格 / 图片自适应样式由 .office-docx-body 统一提供
 * - 标题达到 2 个及以上时展示文档大纲侧栏，点击跳转到对应标题
 */

import { useEffect, useRef, useState } from "react";
import { useTranslation } from "react-i18next";
import mammoth from "mammoth";
import { useOfficeStore, type FileInfo } from "../../../../stores/officeStore";
import { officeApi } from "../../../../services/officeApi";
import { sanitizeDocHtml } from "./purifyConfig";
import { resolveDocBlob } from "./officeBlob";
import { handleClientError } from "../../../../utils/handleError";
import {
  buildDocxOutline,
  pickActiveDocxHeading,
  type DocxHeading,
} from "../docxOutline";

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
  const [headings, setHeadings] = useState<DocxHeading[]>([]);
  const [activeHeadingId, setActiveHeadingId] = useState<string | null>(null);
  const [loading, setLoading] = useState(true);
  const scrollRef = useRef<HTMLDivElement>(null);

  useEffect(() => {
    let cancelled = false;
    setHtml(null);
    setHeadings([]);
    setActiveHeadingId(null);
    setLoading(true);
    setPreviewState("loading");

    async function load() {
      const cached = previewCache[file.id];
      if (cached && cached.mtime === file.mtime) {
        if (cancelled) return;
        const outline = buildDocxOutline(cached.html);
        setHtml(outline.html);
        setHeadings(outline.headings);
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
        const outline = buildDocxOutline(sanitized);
        setHtml(outline.html);
        setHeadings(outline.headings);
        addToCache(file.id, outline.html, file.mtime);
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

  /** 跟随滚动位置高亮当前所在标题 */
  useEffect(() => {
    if (!html || headings.length === 0) return;
    const el = scrollRef.current;
    if (!el) return;
    let raf = 0;
    const update = () => {
      raf = 0;
      const box = el.getBoundingClientRect();
      const positions = headings.map((heading) => {
        const node = el.querySelector<HTMLElement>(`#${heading.id}`);
        const rect = node?.getBoundingClientRect();
        return {
          id: heading.id,
          top: rect ? rect.top - box.top : Number.POSITIVE_INFINITY,
        };
      });
      setActiveHeadingId(pickActiveDocxHeading(positions, 0));
    };
    const onScroll = () => {
      if (!raf) raf = requestAnimationFrame(update);
    };
    update();
    el.addEventListener("scroll", onScroll, { passive: true });
    return () => {
      el.removeEventListener("scroll", onScroll);
      if (raf) cancelAnimationFrame(raf);
    };
  }, [html, headings]);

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

  const scrollToHeading = (id: string) => {
    setActiveHeadingId(id);
    const node = scrollRef.current?.querySelector<HTMLElement>(`#${id}`);
    node?.scrollIntoView({ block: "start", behavior: "smooth" });
  };

  return (
    <div className="flex h-full min-h-0">
      {headings.length >= 2 && (
        <aside
          data-testid="docx-outline"
          aria-label={t("office.docxOutline", "文档大纲")}
          className="office-preview-scroll hidden w-52 shrink-0 overflow-auto border-r border-gray-200 bg-gray-50 px-2 py-3 text-xs dark:border-neutral-700 dark:bg-neutral-900 md:block"
        >
          <p className="mb-2 px-1 font-medium text-gray-500 dark:text-gray-400">
            {t("office.docxOutline", "文档大纲")}
          </p>
          <nav className="space-y-0.5">
            {headings.map((heading) => {
              const active = activeHeadingId === heading.id;
              return (
                <button
                  key={heading.id}
                  type="button"
                  aria-current={active ? "true" : undefined}
                  onClick={() => scrollToHeading(heading.id)}
                  title={heading.text}
                  style={{ paddingLeft: `${(heading.level - 1) * 10 + 6}px` }}
                  className={`block w-full truncate rounded py-1 pr-1 text-left ${
                    active
                      ? "bg-blue-50 font-medium text-blue-700 dark:bg-blue-900/30 dark:text-blue-300"
                      : "text-gray-700 hover:bg-gray-200 dark:text-gray-300 dark:hover:bg-neutral-800"
                  }`}
                >
                  {heading.text}
                </button>
              );
            })}
          </nav>
        </aside>
      )}
      <div
        ref={scrollRef}
        className="h-full min-w-0 flex-1 overflow-auto office-preview-scroll bg-gray-100 dark:bg-neutral-900"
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
    </div>
  );
}
