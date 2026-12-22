/**
 * Office 渲染器二进制来源抽象
 *
 * 办公模块默认走文档下载接口并读写办公预览缓存；
 * 聊天文件面板传入 source（按绝对路径读取 /api/file/stream），
 * 此时不读写办公模块的预览缓存与预览状态，避免跨面板串状态。
 */

import { officeApi } from "../../../../services/officeApi";
import type { FileInfo } from "../../../../stores/officeStore";
import { resolveDocBlob } from "./officeBlob";

export interface OfficeRendererSource {
  /** 读取文件二进制内容（返回 ArrayBuffer） */
  loadBytes: () => Promise<ArrayBuffer>;
}

/** 读取办公文件字节：优先自定义来源，否则走办公模块文档下载接口 */
export async function loadOfficeFileBytes(
  file: FileInfo,
  source: OfficeRendererSource | undefined,
  fallbackMessage: string,
): Promise<ArrayBuffer> {
  if (source) return source.loadBytes();
  const blob = await resolveDocBlob(
    await officeApi.downloadDoc(file.name),
    fallbackMessage,
  );
  return blob.arrayBuffer();
}
