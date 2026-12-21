/**
 * Markdown 本地资源解析工具（预览用）
 */
import { buildBackendFileHtmlUrl } from "../services/backendUrl";

/**
 * 将 Markdown 中的相对图片地址解析为可访问的后端文件 URL。
 * 非相对地址（http/https/data/javascript/绝对 / 开头/锚点）原样返回，
 * 安全性仍由调用方的 isSafeUrl 判定。
 */
export function resolveMarkdownImageSrc(
  src: string,
  baseFilePath?: string,
): string {
  const trimmed = src.trim();
  if (!trimmed || !baseFilePath) return src;
  if (/^(?:[a-z][a-z0-9+.-]*:|\/\/|\/|#)/i.test(trimmed)) return src;

  const suffixIndex = trimmed.search(/[?#]/);
  const rawPath = suffixIndex >= 0 ? trimmed.slice(0, suffixIndex) : trimmed;
  const suffix = suffixIndex >= 0 ? trimmed.slice(suffixIndex) : "";
  if (!rawPath) return src;

  const sepIndex = Math.max(
    baseFilePath.lastIndexOf("/"),
    baseFilePath.lastIndexOf("\\"),
  );
  if (sepIndex < 0) return src;
  const baseDir = baseFilePath.slice(0, sepIndex);
  const segments = baseDir.replace(/\\/g, "/").split("/");
  for (const part of rawPath.replace(/\\/g, "/").split("/")) {
    if (!part || part === ".") continue;
    if (part === "..") {
      if (segments.length > 1) segments.pop();
      continue;
    }
    segments.push(part);
  }
  return `${buildBackendFileHtmlUrl(segments.join("/"))}${suffix}`;
}
