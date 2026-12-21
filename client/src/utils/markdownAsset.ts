/**
 * Markdown 本地资源解析工具（预览用）
 */
import { buildBackendFileHtmlUrl } from "../services/backendUrl";

const WINDOWS_ABS_RE = /^[a-zA-Z]:[\\/]/;

/**
 * 将 Markdown 中的本地相对地址（图片 / 链接）解析为可访问的后端文件 URL。
 * - 相对路径按 Markdown 所在目录解析
 * - Windows 绝对路径（如 C:\out\a.png）直接转为后端文件 URL
 * - 其他协议（http/https/data/javascript/锚点等）原样返回，由调用方做安全判定
 */
export function resolveMarkdownAssetSrc(
  src: string,
  baseFilePath?: string,
): string {
  const trimmed = src.trim();
  if (!trimmed) return src;

  const suffixIndex = trimmed.search(/[?#]/);
  const rawPath = suffixIndex >= 0 ? trimmed.slice(0, suffixIndex) : trimmed;
  const suffix = suffixIndex >= 0 ? trimmed.slice(suffixIndex) : "";
  if (!rawPath) return src;

  if (WINDOWS_ABS_RE.test(rawPath)) {
    return `${buildBackendFileHtmlUrl(rawPath.replace(/\\/g, "/"))}${suffix}`;
  }

  if (!baseFilePath) return src;
  if (/^(?:[a-z][a-z0-9+.-]*:|\/\/|\/|#)/i.test(trimmed)) return src;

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
