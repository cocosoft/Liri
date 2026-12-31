import { useTranslation } from "react-i18next";

export type PdfInlineTool =
  | "text"
  | "stamp"
  | "annotation"
  | "highlight"
  | "image";

export interface PdfInlineTextEdit {
  page: number;
  xPt: number;
  yPt: number;
  leftPct: number;
  topPct: number;
  tool: PdfInlineTool;
  text: string;
  busy: boolean;
  error?: string;
}

/** PDF 页内双击工具的内联编辑框（文字/印章/批注/图片路径）。 */
export function PdfInlineOverlayEditor({
  textEdit,
  imageSuggestions,
  onTextEditChange,
  onTextEditSave,
  onTextEditCancel,
}: {
  textEdit: PdfInlineTextEdit;
  imageSuggestions: string[];
  onTextEditChange?: (text: string) => void;
  onTextEditSave?: () => void;
  onTextEditCancel?: () => void;
}) {
  const { t } = useTranslation();
  return (
    <div
      data-testid="pdf-inline-text-editor"
      className="absolute z-30 flex w-64 max-w-[90%] flex-col gap-1 rounded-md border border-blue-500 bg-white p-1.5 shadow-lg dark:bg-neutral-900"
      style={{
        left: `${textEdit.leftPct}%`,
        top: `${textEdit.topPct}%`,
      }}
      onMouseDown={(event) => event.stopPropagation()}
      onClick={(event) => event.stopPropagation()}
      onDoubleClick={(event) => event.stopPropagation()}
    >
      {textEdit.tool === "image" ? (
        <>
          <input
            data-testid="pdf-inline-text-input"
            autoFocus
            type="text"
            list="pdf-inline-image-paths"
            value={textEdit.text}
            disabled={textEdit.busy}
            placeholder={t(
              "office.pdfInlineImagePlaceholder",
              "选择或输入图片路径（PNG/JPEG）",
            )}
            aria-label={t("office.pdfInlineImageEditorLabel", "图片路径")}
            onChange={(event) => onTextEditChange?.(event.target.value)}
            onKeyDown={(event) => {
              if (event.key === "Escape") {
                event.preventDefault();
                onTextEditCancel?.();
              } else if (event.key === "Enter") {
                event.preventDefault();
                onTextEditSave?.();
              }
            }}
            className="h-7 w-full rounded border border-gray-300 px-1.5 py-1 text-xs text-gray-800 outline-none focus:border-blue-500 dark:border-neutral-600 dark:bg-neutral-800 dark:text-gray-100"
          />
          <datalist id="pdf-inline-image-paths">
            {imageSuggestions.map((item) => (
              <option key={item} value={item} />
            ))}
          </datalist>
        </>
      ) : (
        <textarea
          data-testid="pdf-inline-text-input"
          autoFocus
          value={textEdit.text}
          disabled={textEdit.busy}
          rows={2}
          placeholder={t(
            textEdit.tool === "stamp"
              ? "office.pdfInlineStampPlaceholder"
              : textEdit.tool === "annotation"
                ? "office.pdfInlineAnnotationPlaceholder"
                : "office.pdfInlineTextPlaceholder",
            textEdit.tool === "stamp"
              ? "输入印章文字"
              : textEdit.tool === "annotation"
                ? "输入批注内容"
                : "输入叠加文字",
          )}
          aria-label={t(
            textEdit.tool === "stamp"
              ? "office.pdfInlineStampEditorLabel"
              : textEdit.tool === "annotation"
                ? "office.pdfInlineAnnotationEditorLabel"
                : "office.pdfInlineTextHint",
            textEdit.tool === "stamp"
              ? "印章文字"
              : textEdit.tool === "annotation"
                ? "批注内容"
                : "双击页面位置添加文字",
          )}
          onChange={(event) => onTextEditChange?.(event.target.value)}
          onKeyDown={(event) => {
            if (event.key === "Escape") {
              event.preventDefault();
              onTextEditCancel?.();
            } else if (event.key === "Enter" && !event.shiftKey) {
              event.preventDefault();
              onTextEditSave?.();
            }
          }}
          className="min-h-[40px] w-full resize-y rounded border border-gray-300 px-1.5 py-1 text-xs text-gray-800 outline-none focus:border-blue-500 dark:border-neutral-600 dark:bg-neutral-800 dark:text-gray-100"
        />
      )}
      <div className="flex items-center gap-1 text-[10px]">
        <button
          type="button"
          data-testid="pdf-inline-text-save"
          disabled={textEdit.busy}
          onClick={() => onTextEditSave?.()}
          className="rounded bg-blue-600 px-1.5 py-0.5 text-white hover:bg-blue-700 disabled:opacity-40"
        >
          {t(
            textEdit.tool === "image"
              ? "office.pdfInlineImageSave"
              : textEdit.tool === "stamp"
                ? "office.pdfInlineStampSave"
                : textEdit.tool === "annotation"
                  ? "office.pdfInlineAnnotationSave"
                  : "office.pdfInlineTextSave",
            textEdit.tool === "image"
              ? "添加图片"
              : textEdit.tool === "stamp"
                ? "添加印章"
                : textEdit.tool === "annotation"
                  ? "添加批注"
                  : "添加文字",
          )}
        </button>
        <button
          type="button"
          data-testid="pdf-inline-text-cancel"
          disabled={textEdit.busy}
          onClick={() => onTextEditCancel?.()}
          className="rounded border border-gray-300 px-1.5 py-0.5 hover:bg-gray-100 disabled:opacity-40 dark:border-neutral-600 dark:hover:bg-neutral-800"
        >
          {t("common.cancel", "取消")}
        </button>
      </div>
      {textEdit.error && (
        <div
          role="alert"
          data-testid="pdf-inline-text-error"
          className="text-[10px] text-red-600 dark:text-red-400"
        >
          {textEdit.error}
        </div>
      )}
    </div>
  );
}
