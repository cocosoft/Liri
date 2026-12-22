/**
 * Markdown 本地资源解析工具（预览用）
 */
import { buildBackendFileHtmlUrl } from "../services/backendUrl";

const WINDOWS_ABS_RE = /^[a-zA-Z]:[\\/]/;
const NON_LOCAL_REF_RE = /^(?:[a-z][a-z0-9+.-]*:|\/\/|\/|#)/i;

interface ParsedLocalReference {
  /** 归一化后的本地绝对路径（分隔符统一为 /） */
  path: string;
  /** 原始查询串 / 锚点后缀（?v=1 / #id） */
  suffix: string;
}

function parseLocalReference(
  src: string,
  baseFilePath?: string,
): ParsedLocalReference | null {
  const trimmed = src.trim();
  if (!trimmed) return null;
  const suffixIndex = trimmed.search(/[?#]/);
  const rawPath = suffixIndex >= 0 ? trimmed.slice(0, suffixIndex) : trimmed;
  const suffix = suffixIndex >= 0 ? trimmed.slice(suffixIndex) : "";
  if (!rawPath) return null;

  let decoded = rawPath;
  try {
    decoded = decodeURIComponent(rawPath);
  } catch {
    // @ignore-catch — 非法百分号编码时退回原始引用，仍按路径规则解析
    decoded = rawPath;
  }
  const normalized = decoded.replace(/\\/g, "/");

  if (WINDOWS_ABS_RE.test(trimmed)) {
    return { path: normalized, suffix };
  }
  if (!baseFilePath) return null;
  if (NON_LOCAL_REF_RE.test(trimmed)) return null;

  const normalizedBase = baseFilePath.replace(/\\/g, "/");
  const slash = normalizedBase.lastIndexOf("/");
  if (slash < 0) return null;
  const segments = normalizedBase.slice(0, slash).split("/");
  for (const part of normalized.split("/")) {
    if (!part || part === ".") continue;
    if (part === "..") {
      if (segments.length > 1) segments.pop();
      continue;
    }
    segments.push(part);
  }
  return { path: segments.join("/"), suffix };
}

/**
 * 解析 Markdown 中的本地引用为本地文件绝对路径（用于带鉴权读取）。
 * 远程 URL / 协议引用 / 锚点 / 无基础路径的相对地址返回 null。
 */
export function resolveMarkdownAssetPath(
  src: string,
  baseFilePath?: string,
): string | null {
  return parseLocalReference(src, baseFilePath)?.path ?? null;
}

/**
 * 将 Markdown 中的本地相对地址（图片 / 链接）解析为可访问的后端文件 URL。
 * - 相对路径按 Markdown 所在目录解析（支持 URI 解码与 ../ 归一）
 * - Windows 绝对路径（如 C:\out\a.png）直接转为后端文件 URL
 * - 其他协议（http/https/data/javascript/锚点等）原样返回，由调用方做安全判定
 */
export function resolveMarkdownAssetSrc(
  src: string,
  baseFilePath?: string,
): string {
  const parsed = parseLocalReference(src, baseFilePath);
  if (!parsed) return src;
  return `${buildBackendFileHtmlUrl(parsed.path)}${parsed.suffix}`;
}
