/**
 * 办公文档下载工具：统一走带鉴权的 httpClient，触发浏览器保存。
 * 收敛 CenterPanel / OfficeDocPage 的重复下载逻辑，并返回可展示的失败原因。
 */

import { officeApi } from "../../../services/officeApi";
import { officeService } from "../../../services/officeService";
import { handleClientError } from "../../../utils/handleError";

export interface OfficeDownloadResult {
  ok: boolean;
  /** 后端返回的错误消息（可选，调用方据此给出更具体提示） */
  message?: string;
}

export interface OfficePersistResult extends OfficeDownloadResult {
  file?: string;
  filePath?: string;
  format?: string;
  bytes?: number;
}

/** 触发浏览器保存 Blob（延迟释放 URL，避免下载被立即取消） */
function saveBlob(blob: Blob, filename: string): void {
  const url = URL.createObjectURL(blob);
  const a = document.createElement("a");
  a.href = url;
  a.download = filename;
  document.body.appendChild(a);
  a.click();
  setTimeout(() => {
    a.remove();
    URL.revokeObjectURL(url);
  }, 1000);
}

/** 统一解析 httpClient 响应（Blob 或 {ok:false,error}）并保存 */
function handleBlobResponse(
  res: unknown,
  filename: string,
  context: { action: string },
): OfficeDownloadResult {
  const wrapped = res as
    { ok?: boolean; error?: { message?: string }; data?: unknown } | undefined;
  if (wrapped?.ok === false) {
    const message = wrapped.error?.message;
    handleClientError(new Error(message ?? `office ${context.action} failed`), {
      module: "views:office:officeDownload",
      action: context.action,
    });
    return { ok: false, message };
  }
  const blob = wrapped?.data;
  if (!(blob instanceof Blob) || blob.size === 0) {
    handleClientError(new Error(`office ${context.action} empty blob`), {
      module: "views:office:officeDownload",
      action: context.action,
    });
    return { ok: false };
  }
  saveBlob(blob, filename);
  return { ok: true };
}

/** 下载办公文档并触发浏览器保存 */
export async function downloadOfficeDoc(
  name: string,
): Promise<OfficeDownloadResult> {
  try {
    const res = await officeApi.downloadDoc(name);
    return handleBlobResponse(res, name, { action: "download" });
  } catch (err) {
    handleClientError(err, {
      module: "views:office:officeDownload",
      action: "download",
    });
    return {
      ok: false,
      message: err instanceof Error ? err.message : String(err),
    };
  }
}

/** 导出日历事件为 .ics 并触发浏览器保存 */
export async function downloadCalendarIcs(
  eventId: string,
): Promise<OfficeDownloadResult> {
  try {
    const res = await officeService.exportCalendarEvent(eventId);
    return handleBlobResponse(res, `${eventId}.ics`, {
      action: "calendarExport",
    });
  } catch (err) {
    handleClientError(err, {
      module: "views:office:officeDownload",
      action: "calendarExport",
    });
    return {
      ok: false,
      message: err instanceof Error ? err.message : String(err),
    };
  }
}

// ==================== Office 导出 / 打印（Phase 1） ====================

export type OfficeExportFormat =
  "pdf" | "png" | "docx" | "xlsx" | "pptx" | "csv" | "txt";

const EXPORT_FORMATS_BY_EXT: Record<string, OfficeExportFormat[]> = {
  ".docx": ["pdf", "png", "docx", "txt"],
  ".doc": ["pdf", "png", "docx", "txt"],
  ".odt": ["pdf", "png", "docx", "txt"],
  ".xlsx": ["pdf", "png", "xlsx", "csv"],
  ".xls": ["pdf", "png", "xlsx"],
  ".ods": ["pdf", "png", "xlsx"],
  ".pptx": ["pdf", "png", "pptx"],
  ".ppt": ["pdf", "png", "pptx"],
  ".odp": ["pdf", "png", "pptx"],
  ".pdf": ["pdf", "png"],
  ".csv": ["csv"],
  ".txt": ["txt"],
};

/** 按文件扩展名返回可用导出格式（与后端导出能力矩阵一致） */
export function getOfficeExportFormats(fileName: string): OfficeExportFormat[] {
  const match = /\.[^.]+$/.exec(fileName);
  if (!match) return [];
  return EXPORT_FORMATS_BY_EXT[match[0].toLowerCase()] ?? [];
}

/** 导出指定格式并触发浏览器保存 */
export async function exportOfficeDoc(
  name: string,
  format: OfficeExportFormat,
  options: {
    page?: number;
    dpi?: number;
    sheet?: string;
    range?: string;
    pages?: string;
  } = {},
): Promise<OfficeDownloadResult> {
  try {
    const res = await officeApi.exportDoc(name, { ...options, format });
    const base = name.replace(/\.[^.]+$/, "");
    return handleBlobResponse(res, `${base}.${format}`, {
      action: "export",
    });
  } catch (err) {
    handleClientError(err, {
      module: "views:office:officeDownload",
      action: "export",
    });
    return {
      ok: false,
      message: err instanceof Error ? err.message : String(err),
    };
  }
}

/** #684：导出并保存到输出目录，返回可读路径 */
export async function exportOfficeDocToOutput(
  name: string,
  format: OfficeExportFormat,
  options: {
    page?: number;
    dpi?: number;
    sheet?: string;
    range?: string;
    pages?: string;
  } = {},
): Promise<OfficePersistResult> {
  try {
    const res = await officeApi.exportDocToOutput(name, {
      ...options,
      format,
    });
    const wrapped = res as
      | {
          ok?: boolean;
          error?: { message?: string };
          data?: {
            file?: string;
            filePath?: string;
            format?: string;
            bytes?: number;
          };
        }
      | undefined;
    if (wrapped?.ok === false) {
      const message = wrapped.error?.message;
      handleClientError(new Error(message ?? "office persist export failed"), {
        module: "views:office:officeDownload",
        action: "export",
      });
      return { ok: false, message };
    }
    const data = wrapped?.data;
    if (!data?.filePath) {
      handleClientError(new Error("office persist export missing filePath"), {
        module: "views:office:officeDownload",
        action: "export",
      });
      return { ok: false, message: "导出结果缺少文件路径" };
    }
    return {
      ok: true,
      file: data.file,
      filePath: data.filePath,
      format: data.format ?? format,
      bytes: data.bytes,
    };
  } catch (err) {
    handleClientError(err, {
      module: "views:office:officeDownload",
      action: "export",
    });
    return {
      ok: false,
      message: err instanceof Error ? err.message : String(err),
    };
  }
}

/** 通过隐藏 iframe 打印服务端生成的 PDF（打印与导出 PDF 同源） */
function printPdfBlob(blob: Blob): void {
  const url = URL.createObjectURL(blob);
  const iframe = document.createElement("iframe");
  iframe.style.cssText =
    "position:fixed;right:0;bottom:0;width:0;height:0;border:0;visibility:hidden";
  iframe.src = url;
  iframe.onload = () => {
    try {
      const win = iframe.contentWindow;
      if (!win) return;
      win.focus();
      win.print();
    } catch (err) {
      handleClientError(err, {
        module: "views:office:officeDownload",
        action: "print",
      });
    }
  };
  document.body.appendChild(iframe);
  setTimeout(() => {
    iframe.remove();
    URL.revokeObjectURL(url);
  }, 60000);
}

/** 请求服务端生成打印用 PDF 并唤起打印（可传 pages 页范围切片） */
export async function printOfficeDoc(
  name: string,
  options: { pages?: string } = {},
): Promise<OfficeDownloadResult> {
  try {
    const res = await officeApi.printDoc(name, options);
    const wrapped = res as
      | { ok?: boolean; error?: { message?: string }; data?: unknown }
      | undefined;
    if (wrapped?.ok === false) {
      const message = wrapped.error?.message;
      handleClientError(new Error(message ?? "office print failed"), {
        module: "views:office:officeDownload",
        action: "print",
      });
      return { ok: false, message };
    }
    const blob = wrapped?.data;
    if (!(blob instanceof Blob) || blob.size === 0) {
      handleClientError(new Error("office print empty blob"), {
        module: "views:office:officeDownload",
        action: "print",
      });
      return { ok: false };
    }
    printPdfBlob(blob);
    return { ok: true };
  } catch (err) {
    handleClientError(err, {
      module: "views:office:officeDownload",
      action: "print",
    });
    return {
      ok: false,
      message: err instanceof Error ? err.message : String(err),
    };
  }
}
