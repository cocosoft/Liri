/**
 * PdfAnalyzeButton — 选择 PDF → 上传附件 → image_analysis(action=pdf)
 *
 * 复用通用文件上传（fileService.upload，落盘到附件目录），不改变图片上传通道；
 * 后端 pdf action 会渲染首页并做完整分析（metadata/colors/content）。
 */
import { useRef, useState } from "react";
import { useTranslation } from "react-i18next";

const MAX_PDF_BYTES = 10 * 1024 * 1024;

interface Props {
  onFile: (file: File) => void;
  disabled?: boolean;
}

export default function PdfAnalyzeButton({ onFile, disabled }: Props) {
  const { t } = useTranslation();
  const inputRef = useRef<HTMLInputElement>(null);
  const [error, setError] = useState<string | null>(null);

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
          setError(null);
          onFile(file);
        }}
      />
      <button
        type="button"
        onClick={() => inputRef.current?.click()}
        disabled={disabled}
        className="w-full px-2.5 py-1.5 rounded text-xs border border-gray-600/30 bg-gray-700/40 text-gray-300 hover:bg-gray-600/50 disabled:opacity-40 cursor-pointer"
      >
        📄 {t("image.analyzePdf")}
      </button>
      {error && <div className="mt-1 text-[10px] text-red-400">{error}</div>}
    </div>
  );
}
