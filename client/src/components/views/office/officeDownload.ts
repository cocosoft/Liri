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
    | { ok?: boolean; error?: { message?: string }; data?: unknown }
    | undefined;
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
