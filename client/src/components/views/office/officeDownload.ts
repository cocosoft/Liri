/**
 * 办公文档下载工具：统一走带鉴权的 httpClient，触发浏览器保存。
 * 收敛 CenterPanel（三处）与 OfficeDocPage 的重复下载逻辑，并返回可展示的失败原因。
 */

import { officeApi } from "../../../services/officeApi";
import { handleClientError } from "../../../utils/handleError";

export interface OfficeDownloadResult {
  ok: boolean;
  /** 后端返回的错误消息（可选，调用方据此给出更具体提示） */
  message?: string;
}

/** 下载文档并触发浏览器保存 */
export async function downloadOfficeDoc(
  name: string,
): Promise<OfficeDownloadResult> {
  try {
    const res = await officeApi.downloadDoc(name);
    const wrapped = res as unknown as {
      ok?: boolean;
      error?: { message?: string };
      data?: unknown;
    };
    if (wrapped?.ok === false) {
      const message = wrapped.error?.message;
      handleClientError(new Error(message ?? "office download failed"), {
        module: "views:office:officeDownload",
        action: "download",
      });
      return { ok: false, message };
    }
    const blob = wrapped?.data;
    if (!(blob instanceof Blob) || blob.size === 0) {
      handleClientError(new Error("office download empty blob"), {
        module: "views:office:officeDownload",
        action: "download",
      });
      return { ok: false };
    }
    const url = URL.createObjectURL(blob);
    const a = document.createElement("a");
    a.href = url;
    a.download = name;
    a.click();
    URL.revokeObjectURL(url);
    return { ok: true };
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
