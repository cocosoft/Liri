/**
 * Office 预览工具栏 / 文件列表的「打印 / 导出」按钮组（2026-12-25，Phase 1）。
 * - 打印：服务端生成 PDF 后经隐藏 iframe 唤起打印（与导出 PDF 同源）；
 * - 导出：按文件类型给出格式列表，成功后触发浏览器保存；
 * - 引擎缺失/转换失败时展示后端返回的可行动提示（不伪造成功）。
 */
import { useState } from "react";
import { useTranslation } from "react-i18next";
import {
  exportOfficeDoc,
  getOfficeExportFormats,
  printOfficeDoc,
  type OfficeExportFormat,
} from "./officeDownload";

const FORMAT_LABELS: Record<OfficeExportFormat, string> = {
  pdf: "PDF",
  png: "PNG 图片",
  docx: "Word (DOCX)",
  xlsx: "Excel (XLSX)",
  pptx: "PowerPoint (PPTX)",
  csv: "CSV（当前工作表）",
  txt: "纯文本 (TXT)",
};

export interface OfficeExportMenuProps {
  fileName: string;
  onError?: (message: string) => void;
  variant?: "toolbar" | "link";
}

export function OfficeExportMenu({
  fileName,
  onError,
  variant = "toolbar",
}: OfficeExportMenuProps) {
  const { t } = useTranslation();
  const [busy, setBusy] = useState<"print" | "export" | null>(null);
  const [menuOpen, setMenuOpen] = useState(false);
  const formats = getOfficeExportFormats(fileName);
  if (formats.length === 0) return null;

  const buttonClass =
    variant === "link"
      ? "text-xs text-blue-600 dark:text-blue-400 hover:underline shrink-0 ml-2 disabled:opacity-50"
      : "px-2 py-0.5 text-xs rounded hover:bg-gray-200 dark:hover:bg-gray-700 text-gray-600 dark:text-gray-400 disabled:opacity-40";

  async function handlePrint() {
    if (busy) return;
    setBusy("print");
    try {
      const result = await printOfficeDoc(fileName);
      if (!result.ok) {
        onError?.(
          result.message ||
            t("office.printFailed", "打印失败（请确认已安装 LibreOffice）"),
        );
      }
    } finally {
      setBusy(null);
    }
  }

  async function handleExport(format: OfficeExportFormat) {
    setMenuOpen(false);
    if (busy) return;
    setBusy("export");
    try {
      const result = await exportOfficeDoc(fileName, format);
      if (!result.ok) {
        onError?.(
          result.message ||
            t("office.exportFailed", "导出失败（请确认已安装 LibreOffice）"),
        );
      }
    } finally {
      setBusy(null);
    }
  }

  return (
    <div
      className="relative inline-flex items-center gap-1"
      onClick={(event) => event.stopPropagation()}
      data-testid="office-export-menu"
    >
      <button
        type="button"
        disabled={busy !== null}
        data-testid="office-print-btn"
        title={t("office.print", "打印")}
        className={buttonClass}
        onClick={() => void handlePrint()}
      >
        {busy === "print"
          ? t("office.printing", "生成打印件…")
          : t("office.print", "打印")}
      </button>
      <button
        type="button"
        disabled={busy !== null}
        data-testid="office-export-btn"
        aria-haspopup="menu"
        aria-expanded={menuOpen}
        title={t("office.export", "导出")}
        className={buttonClass}
        onClick={() => setMenuOpen((open) => !open)}
      >
        {busy === "export"
          ? t("office.exporting", "导出中…")
          : `${t("office.export", "导出")} ▾`}
      </button>
      {menuOpen && (
        <div
          role="menu"
          aria-label={t("office.export", "导出")}
          className="absolute right-0 top-full z-50 mt-1 flex min-w-[150px] flex-col gap-0.5 rounded border border-gray-200 bg-white p-1 shadow-lg dark:border-gray-700 dark:bg-gray-800"
        >
          {formats.map((format) => (
            <button
              key={format}
              type="button"
              role="menuitem"
              data-testid={`office-export-${format}`}
              disabled={busy !== null}
              onClick={() => void handleExport(format)}
              className="rounded px-3 py-1 text-left text-xs text-gray-700 hover:bg-gray-100 disabled:opacity-50 dark:text-gray-200 dark:hover:bg-gray-700"
            >
              {t(`office.exportFormat.${format}`, FORMAT_LABELS[format])}
            </button>
          ))}
        </div>
      )}
    </div>
  );
}
