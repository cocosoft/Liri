/**
 * 预览文件通用外部动作：带鉴权流下载 + 系统应用打开。
 * 供聊天文件面板头部与文件浏览页预览弹窗共用，避免重复实现。
 */
import { http } from "../services/httpClient";
import { openLocalFile } from "../services/fileOpenService";

/** 通过带鉴权的文件流接口下载文件（避免直连 URL 无鉴权头 401） */
export async function downloadPreviewFile(
  path: string,
  name: string,
): Promise<void> {
  if (!path) throw new Error("missing file path");
  const res = await http.get<Blob>(
    `/api/file/stream?path=${encodeURIComponent(path)}`,
    { responseType: "blob" },
  );
  if (res.ok === false) {
    throw new Error(res.error?.message || "download failed");
  }
  if (typeof URL.createObjectURL !== "function") {
    throw new Error("URL.createObjectURL unavailable");
  }
  const url = URL.createObjectURL(res.data as Blob);
  try {
    const anchor = document.createElement("a");
    anchor.href = url;
    anchor.download = name || "download";
    document.body.appendChild(anchor);
    anchor.click();
    anchor.remove();
  } finally {
    URL.revokeObjectURL?.(url);
  }
}

/** 用系统默认应用打开本地文件（后端 /api/file/open 带鉴权） */
export async function openPreviewFileInSystem(path: string): Promise<void> {
  if (!path) throw new Error("missing file path");
  await openLocalFile(path);
}
