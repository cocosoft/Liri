/**
 * PdfAnalyzeButton — 选择 PDF + 页码 → 上传附件 → image_analysis(action=pdf)
 *
 * 复用通用文件上传（fileService.upload，落盘到附件目录），不改变图片上传通道；
 * 后端 pdf action 会渲染指定页并做完整分析（metadata/colors/content）。
 */
import { useRef, useState } from "react";
import { useTranslation } from "react-i18next";
import { MAX_PDF_PAGES, parsePdfPageInput } from "./pdfPageInput";

const MAX_PDF_BYTES = 10 * 1024 * 1024;

interface Props {
  onFile: (file: File, pages: number[]) => void;
  disabled?: boolean;
}

export default function PdfAnalyzeButton({ onFile, disabled }: Props) {
  const { t } = useTranslation();
  const inputRef = useRef<HTMLInputElement>(null);
  const [error, setError] = useState<string | null>(null);
  const [pageInput, setPageInput] = useState("1");

  return (
    <div>
      <input
        ref={inputRef}
        type="file"
        accept=".pdf,application/pdf"
        className="hidden"
        onChange={(e) => {
          const file = e.target.files?.[0];
          e.target.value = "";
          if (!file) return;
          if (
            (file.type && file.type !== "application/pdf") ||
            !file.name.toLowerCase().endsWith(".pdf")
          ) {
            setError(t("image.invalidPdfFile"));
            return;
          }
          if (file.size > MAX_PDF_BYTES) {
            setError(t("image.pdfTooLarge"));
            return;
          }
          const pages = parsePdfPageInput(pageInput);
          if (pages.length === 0) {
            setError(t("image.invalidPdfPage"));
            return;
          }
          if (pages.length > MAX_PDF_PAGES) {
            setError(t("image.tooManyPdfPages", { max: MAX_PDF_PAGES }));
            return;
          }
          setError(null);
          onFile(file, pages);
        }}
      />
      <div className="flex items-center gap-1">
        <input
          type="text"
          value={pageInput}
          onChange={(e) => setPageInput(e.target.value)}
          placeholder={t("image.pdfPagePlaceholder")}
          title={t("image.pdfPages")}
          aria-label={t("image.pdfPages")}
          className="w-16 rounded border border-gray-600/40 bg-gray-800 px-1.5 py-1.5 text-xs text-gray-300"
        />
        <button
          type="button"
          onClick={() => inputRef.current?.click()}
          disabled={disabled}
          className="flex-1 px-2.5 py-1.5 rounded text-xs border border-gray-600/30 bg-gray-700/40 text-gray-300 hover:bg-gray-600/50 disabled:opacity-40 cursor-pointer"
        >
          📄 {t("image.analyzePdf")}
        </button>
      </div>
      {error && <div className="mt-1 text-[10px] text-red-400">{error}</div>}
    </div>
  );
}
