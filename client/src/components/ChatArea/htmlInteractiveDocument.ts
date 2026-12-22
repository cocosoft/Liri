/**
 * HTML 交互预览文档构建（对标 dsh html bootstrap）
 *
 * 交互模式同样通过带鉴权头的 http 读取源 HTML 与其相对静态资源（脚本/样式/图片/媒体），
 * 打包成自包含文档写入 iframe srcDoc：不依赖 /api/file/html/ 直连 URL，
 * 因此本机配置 API 密钥时不会 401；资源 URL 在沙箱 iframe 内部创建
 * （不透明源不能加载父页面创建的 blob URL）。
 */

export type HtmlRelativeAssetKind = "script" | "stylesheet" | "media";

/** 资源在 HTML 中的属性名（src / href / poster） */
export type HtmlRelativeAssetAttr = "src" | "href" | "poster";

export interface HtmlRelativeAssetRef {
  kind: HtmlRelativeAssetKind;
  attr: HtmlRelativeAssetAttr;
  /** HTML 中的原始引用（用于精确替换对应属性） */
  reference: string;
  /** 解析后的本地文件路径 */
  filePath: string;
}

export interface HtmlInteractiveAsset {
  kind: HtmlRelativeAssetKind;
  attr: HtmlRelativeAssetAttr;
  reference: string;
  mime: string;
  /** 资源字节的 base64 */
  base64: string;
}

/** 交互预览相对资源数量上限（对齐 dsh：64 个） */
const MAX_RELATIVE_ASSETS = 64;
/** 单次编码给 btoa 的字节块大小（避免展开参数过多导致栈溢出） */
const BASE64_CHUNK_BYTES = 0x8000;

const MEDIA_MIME_BY_EXT: Record<string, string> = {
  ".png": "image/png",
  ".jpg": "image/jpeg",
  ".jpeg": "image/jpeg",
  ".gif": "image/gif",
  ".svg": "image/svg+xml",
  ".webp": "image/webp",
  ".ico": "image/x-icon",
  ".bmp": "image/bmp",
  ".avif": "image/avif",
  ".mp3": "audio/mpeg",
  ".wav": "audio/wav",
  ".ogg": "audio/ogg",
  ".mp4": "video/mp4",
  ".webm": "video/webm",
  ".woff": "font/woff",
  ".woff2": "font/woff2",
  ".ttf": "font/ttf",
};

function isRemoteOrInlineReference(reference: string): boolean {
  return (
    reference.startsWith("//") ||
    reference.startsWith("#") ||
    /^[a-z][a-z0-9+.-]*:/i.test(reference)
  );
}

/**
 * 按 HTML 所在目录解析相对资源路径。
 * 外链 / 内联引用 / 根路径 / 越出盘符（根）的引用返回 null。
 */
export function resolveRelativeAssetPath(
  baseFilePath: string,
  reference: string,
): string | null {
  const trimmed = reference.trim();
  if (!trimmed || isRemoteOrInlineReference(trimmed)) return null;
  const withoutSuffix = trimmed.split(/[?#]/, 1)[0] ?? "";
  if (!withoutSuffix) return null;
  let decoded = withoutSuffix;
  try {
    decoded = decodeURIComponent(withoutSuffix);
  } catch {
    // @ignore-catch — 非法百分号编码时退回原始引用，仍按路径规则解析
    decoded = withoutSuffix;
  }
  if (decoded.startsWith("/") || decoded.startsWith("\\")) return null;
  const sep = baseFilePath.includes("\\") ? "\\" : "/";
  const parts = baseFilePath.split(/[\\/]/);
  parts.pop();
  for (const segment of decoded.split(/[\\/]/)) {
    if (!segment || segment === ".") continue;
    if (segment === "..") {
      if (parts.length <= 1) return null;
      parts.pop();
      continue;
    }
    parts.push(segment);
  }
  return parts.join(sep);
}

/** 按资源路径/类型推断加载时的 MIME */
export function mimeForRelativeAsset(
  kind: HtmlRelativeAssetKind,
  filePath: string,
): string {
  if (kind === "script") return "text/javascript";
  if (kind === "stylesheet") return "text/css";
  const dot = filePath.lastIndexOf(".");
  const ext = dot >= 0 ? filePath.slice(dot).toLowerCase() : "";
  return MEDIA_MIME_BY_EXT[ext] ?? "application/octet-stream";
}

/** 收集 HTML 中需要打包的相对脚本、样式表与媒体资源（去重、限流） */
export function collectRelativeAssetRefs(
  rawHtml: string,
  baseFilePath: string,
): HtmlRelativeAssetRef[] {
  const doc = new DOMParser().parseFromString(rawHtml, "text/html");
  // 含 <base href> 时相对地址解析交给浏览器（对齐 dsh），不按源文件目录打包资源
  if (doc.querySelector("base[href]")) return [];
  const refs: HtmlRelativeAssetRef[] = [];
  const seen = new Set<string>();
  const add = (
    kind: HtmlRelativeAssetKind,
    attr: HtmlRelativeAssetAttr,
    reference: string | null,
  ) => {
    if (!reference || refs.length >= MAX_RELATIVE_ASSETS) return;
    const filePath = resolveRelativeAssetPath(baseFilePath, reference);
    if (!filePath) return;
    const key = `${kind}:${attr}:${reference}`;
    if (seen.has(key)) return;
    seen.add(key);
    refs.push({ kind, attr, reference, filePath });
  };

  doc.querySelectorAll("script[src]").forEach((node) => {
    add("script", "src", node.getAttribute("src"));
  });
  doc.querySelectorAll('link[rel~="stylesheet" i][href]').forEach((node) => {
    add("stylesheet", "href", node.getAttribute("href"));
  });
  doc
    .querySelectorAll(
      "img[src], source[src], video[src], video[poster], audio[src], embed[src]",
    )
    .forEach((node) => {
      if (node.getAttribute("poster")) {
        add("media", "poster", node.getAttribute("poster"));
      } else {
        add("media", "src", node.getAttribute("src"));
      }
    });
  return refs;
}

/** UTF-8 文本 → base64（分块编码避免栈溢出） */
function encodeBase64Utf8(text: string): string {
  const bytes = new TextEncoder().encode(text);
  let binary = "";
  for (let i = 0; i < bytes.length; i += BASE64_CHUNK_BYTES) {
    binary += String.fromCharCode(...bytes.subarray(i, i + BASE64_CHUNK_BYTES));
  }
  return btoa(binary);
}

/** 将源 HTML 与已读取的相对资源打包为自包含交互预览文档 */
export function buildInteractiveHtmlDocument(
  rawHtml: string,
  assets: readonly HtmlInteractiveAsset[],
): string {
  const payload = encodeBase64Utf8(JSON.stringify({ html: rawHtml, assets }));
  return `<!doctype html><meta charset="utf-8"><script>(()=>{
const bytes=s=>{const b=atob(s);const u=new Uint8Array(b.length);for(let i=0;i<b.length;i++)u[i]=b.charCodeAt(i);return u;};
const bundle=JSON.parse(new TextDecoder('utf-8').decode(bytes("${payload}")));
let html=bundle.html;
if(bundle.assets.length){
  const parsed=new DOMParser().parseFromString(html,'text/html');
  for(const asset of bundle.assets){
    const url=URL.createObjectURL(new Blob([bytes(asset.base64)],{type:asset.mime}));
    const selector=asset.kind==='script'?'script[src]':asset.kind==='stylesheet'?'link[rel~="stylesheet" i][href]':'img['+asset.attr+'],source['+asset.attr+'],video['+asset.attr+'],audio['+asset.attr+'],embed['+asset.attr+']';
    for(const element of parsed.querySelectorAll(selector)){
      if(element.getAttribute(asset.attr)===asset.reference)element.setAttribute(asset.attr,url);
    }
  }
  html='<!doctype html>'+parsed.documentElement.outerHTML;
}
document.open();document.write(html);document.close();
})()</script>`;
}
