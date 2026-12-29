/**
 * Office 预览工具栏 / 文件列表的「打印 / 导出」按钮组（2026-12-25，Phase 1）。
 * - 打印：服务端生成 PDF 后经隐藏 iframe 唤起打印（与导出 PDF 同源）；
 * - 导出：按文件类型给出格式列表，成功后触发浏览器保存；
 * - 引擎缺失/转换失败时展示后端返回的可行动提示（不伪造成功）。
 */
import { useState } from "react";
import { useTranslation } from "react-i18next";
import { useOfficeStore } from "../../../stores/officeStore";
import {
  exportOfficeDoc,
  exportOfficeDocToOutput,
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
  const [printMenuOpen, setPrintMenuOpen] = useState(false);
  const [printPages, setPrintPages] = useState("");
  const [exportDialog, setExportDialog] = useState<"csv" | "png" | null>(null);
  const [exportSheet, setExportSheet] = useState("");
  const [exportPage, setExportPage] = useState("1");
  const [exportRange, setExportRange] = useState("");
  const [persistToOutput, setPersistToOutput] = useState(false);
  const [persistResult, setPersistResult] = useState<{
    file?: string;
    filePath: string;
  } | null>(null);
  const previewAnchor = useOfficeStore((state) => state.previewAnchor);
  const isSpreadsheet = /\.(xlsx|xls|ods)$/i.test(fileName);
  const currentSheet =
    previewAnchor?.kind === "xlsx" ? previewAnchor.sheetName : undefined;
  const formats = getOfficeExportFormats(fileName);
  if (formats.length === 0) return null;

  const buttonClass =
    variant === "link"
      ? "text-xs text-blue-600 dark:text-blue-400 hover:underline shrink-0 ml-2 disabled:opacity-50"
      : "px-2 py-0.5 text-xs rounded hover:bg-gray-200 dark:hover:bg-gray-700 text-gray-600 dark:text-gray-400 disabled:opacity-40";

  async function handlePrint(pagesInput?: string) {
    if (busy) return;
    const pages = pagesInput?.trim();
    setPrintMenuOpen(false);
    setBusy("print");
    try {
      const result = await printOfficeDoc(fileName, pages ? { pages } : {});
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

  async function runExport(
    format: OfficeExportFormat,
    options: { page?: number; sheet?: string; range?: string } = {},
  ) {
    if (busy) return;
    setBusy("export");
    try {
      if (persistToOutput) {
        const result =
          Object.keys(options).length > 0
            ? await exportOfficeDocToOutput(fileName, format, options)
            : await exportOfficeDocToOutput(fileName, format);
        if (!result.ok || !result.filePath) {
          onError?.(
            result.message ||
              t("office.exportFailed", "导出失败（请确认已安装 LibreOffice）"),
          );
          return;
        }
        setPersistResult({ file: result.file, filePath: result.filePath });
        return;
      }
      const result =
        Object.keys(options).length > 0
          ? await exportOfficeDoc(fileName, format, options)
          : await exportOfficeDoc(fileName, format);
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

  async function handleExport(format: OfficeExportFormat) {
    setMenuOpen(false);
    if (busy) return;
    if (format === "csv" || format === "png") {
      setPrintMenuOpen(false);
      setExportSheet(currentSheet ?? "");
      setExportPage("1");
      setExportRange("");
      setExportDialog(format);
      return;
    }
    await runExport(format);
  }

  function handleConfirmExport() {
    const dialog = exportDialog;
    if (!dialog || busy) return;
    const sheet = exportSheet.trim();
    const options: { page?: number; sheet?: string; range?: string } = {};
    if (sheet) options.sheet = sheet;
    if (dialog === "png") {
      const pageText = exportPage.trim();
      if (!/^[1-9]\d*$/.test(pageText)) {
        onError?.(t("office.exportInvalidPage", "请输入有效的正整数页码"));
        return;
      }
      options.page = Number(pageText);
      const range = exportRange.trim();
      if (range) options.range = range;
    }
    setExportDialog(null);
    void runExport(dialog, options);
  }

  return (
    <div
      className="relative inline-flex items-center gap-1"
      onClick={(event) => event.stopPropagation()}
      data-testid="office-export-menu"
    >
      <div className="relative">
        <button
          type="button"
          disabled={busy !== null}
          data-testid="office-print-btn"
          aria-haspopup="dialog"
          aria-expanded={printMenuOpen}
          title={t("office.print", "打印")}
          className={buttonClass}
          onClick={() => {
            setMenuOpen(false);
            setExportDialog(null);
            setPrintMenuOpen((open) => !open);
          }}
        >
          {busy === "print"
            ? t("office.printing", "生成打印件…")
            : t("office.print", "打印")}
        </button>
        {printMenuOpen && (
          <div
            role="dialog"
            aria-label={t("office.printOptions", "打印选项")}
            data-testid="office-print-menu"
            className="absolute left-0 top-full z-50 mt-1 flex min-w-[230px] flex-col gap-1.5 rounded border border-gray-200 bg-white p-2 shadow-lg dark:border-gray-700 dark:bg-gray-800"
          >
            <label className="text-xs text-gray-500 dark:text-gray-400">
              {t("office.printPagesLabel", "页码范围（如 1-3，留空打印全部）")}
              <input
                type="text"
                data-testid="office-print-pages-input"
                value={printPages}
                onChange={(event) => setPrintPages(event.target.value)}
                placeholder={t(
                  "office.printPagesPlaceholder",
                  "1-3 或 1,4,7-9",
                )}
                className="mt-1 w-full rounded border border-gray-300 px-2 py-1 text-xs text-gray-800 dark:border-gray-600 dark:bg-gray-900 dark:text-gray-100"
              />
            </label>
            <button
              type="button"
              disabled={busy !== null}
              data-testid="office-print-confirm"
              onClick={() => void handlePrint(printPages)}
              className="rounded bg-blue-600 px-2 py-1 text-xs text-white hover:bg-blue-700 disabled:opacity-50"
            >
              {t("office.print", "打印")}
            </button>
          </div>
        )}
      </div>
      <button
        type="button"
        disabled={busy !== null}
        data-testid="office-export-btn"
        aria-haspopup="menu"
        aria-expanded={menuOpen}
        title={t("office.export", "导出")}
        className={buttonClass}
        onClick={() => {
          setPrintMenuOpen(false);
          setExportDialog(null);
          setMenuOpen((open) => !open);
        }}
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
          <label className="mt-0.5 flex items-center gap-1.5 border-t border-gray-200 px-2 py-1 text-xs text-gray-600 dark:border-gray-700 dark:text-gray-300">
            <input
              type="checkbox"
              data-testid="office-export-persist"
              checked={persistToOutput}
              onChange={(event) => setPersistToOutput(event.target.checked)}
            />
            {t("office.exportToOutput", "保存到输出目录")}
          </label>
        </div>
      )}
      {exportDialog && (
        <div
          role="dialog"
          aria-label={t("office.exportOptions", "导出选项")}
          data-testid="office-export-options"
          className="absolute right-0 top-full z-50 mt-1 flex min-w-[230px] flex-col gap-1.5 rounded border border-gray-200 bg-white p-2 shadow-lg dark:border-gray-700 dark:bg-gray-800"
        >
          {exportDialog === "png" && (
            <label className="text-xs text-gray-500 dark:text-gray-400">
              {t("office.exportPageLabel", "页码（PNG 导出）")}
              <input
                type="text"
                data-testid="office-export-page-input"
                value={exportPage}
                onChange={(event) => setExportPage(event.target.value)}
                placeholder={t("office.exportPagePlaceholder", "1")}
                className="mt-1 w-full rounded border border-gray-300 px-2 py-1 text-xs text-gray-800 dark:border-gray-600 dark:bg-gray-900 dark:text-gray-100"
              />
            </label>
          )}
          {isSpreadsheet && (
            <label className="text-xs text-gray-500 dark:text-gray-400">
              {t("office.exportSheetLabel", "工作表（多表工作簿必填）")}
              <input
                type="text"
                data-testid="office-export-sheet-input"
                value={exportSheet}
                onChange={(event) => setExportSheet(event.target.value)}
                placeholder={t(
                  "office.exportSheetPlaceholder",
                  "留空用于单表；多表请填写工作表名",
                )}
                className="mt-1 w-full rounded border border-gray-300 px-2 py-1 text-xs text-gray-800 dark:border-gray-600 dark:bg-gray-900 dark:text-gray-100"
              />
            </label>
          )}
          {exportDialog === "png" && isSpreadsheet && (
            <label className="text-xs text-gray-500 dark:text-gray-400">
              {t("office.exportRangeLabel", "区域（可选，如 A1:D10）")}
              <input
                type="text"
                data-testid="office-export-range-input"
                value={exportRange}
                onChange={(event) => setExportRange(event.target.value)}
                placeholder={t("office.exportRangePlaceholder", "A1:D10")}
                className="mt-1 w-full rounded border border-gray-300 px-2 py-1 text-xs text-gray-800 dark:border-gray-600 dark:bg-gray-900 dark:text-gray-100"
              />
            </label>
          )}
          <div className="flex gap-1.5">
            <button
              type="button"
              disabled={busy !== null}
              data-testid="office-export-confirm"
              onClick={handleConfirmExport}
              className="rounded bg-blue-600 px-2 py-1 text-xs text-white hover:bg-blue-700 disabled:opacity-50"
            >
              {t("office.exportConfirm", "导出")}
            </button>
            <button
              type="button"
              disabled={busy !== null}
              data-testid="office-export-cancel"
              onClick={() => setExportDialog(null)}
              className="rounded border border-gray-300 px-2 py-1 text-xs text-gray-700 hover:bg-gray-100 disabled:opacity-50 dark:border-gray-600 dark:text-gray-200 dark:hover:bg-gray-700"
            >
              {t("office.cancel", "取消")}
            </button>
          </div>
        </div>
      )}
      {persistResult && (
        <div
          data-testid="office-export-persist-result"
          className="absolute right-0 top-full z-40 mt-1 max-w-[340px] truncate rounded border border-green-200 bg-green-50 px-2 py-1 text-xs text-green-700 shadow dark:border-green-800 dark:bg-green-950 dark:text-green-300"
          title={persistResult.filePath}
        >
          {t("office.exportSavedTo", "已保存到：")}
          {persistResult.filePath}
        </div>
      )}
    </div>
  );
}
