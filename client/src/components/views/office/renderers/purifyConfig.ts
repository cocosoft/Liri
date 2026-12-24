/**
 * DOMPurify 白名单配置（集中维护）
 * 保留 mammoth/SheetJS 输出的文档排版样式，同时过滤恶意内容
 *
 * 注意：实施后需用包含表格、图片、删除线、下划线的 .docx 验证标签覆盖
 */

import DOMPurify from "dompurify";

export const DOC_PURIFY_CONFIG = {
  ALLOWED_TAGS: [
    "p",
    "h1",
    "h2",
    "h3",
    "h4",
    "h5",
    "h6",
    "table",
    "thead",
    "tbody",
    "tr",
    "td",
    "th",
    "img",
    "a",
    "ul",
    "ol",
    "li",
    "br",
    "strong",
    "em",
    "span",
    "div",
    "pre",
    "code",
    "blockquote",
    "hr",
    "sup",
    "sub",
    "s",
    "u",
    "dl",
    "dt",
    "dd",
    "figure",
    "figcaption",
  ],
  ALLOWED_ATTR: [
    "href",
    "src",
    "alt",
    "style",
    "class",
    "colspan",
    "rowspan",
    "width",
    "height",
    "id",
    "title",
  ],
  ALLOW_DATA_ATTR: false,
};

/**
 * 安全清洗 HTML 内容
 * 使用集中配置的白名单，保留文档排版
 */
export function sanitizeDocHtml(html: string): string {
  return DOMPurify.sanitize(html, DOC_PURIFY_CONFIG) as unknown as string;
}

/**
 * pptx-viewer 缩略图 SVG 清洗配置。
 *
 * pptx-viewer 用 foreignObject 承载文本与表格（XHTML）、用 blob:/data: 承载图片；
 * 仅开 svg profile 会把 foreignObject 整棵子树剥掉，幻灯片只剩空白底板。
 * 需同时启用 svg + html profile、允许 foreignObject 并声明其为 HTML 集成点，
 * 仍由 DOMPurify 过滤 script / 事件属性 / javascript: 链接。
 */
const PPTX_SVG_PURIFY_CONFIG = {
  USE_PROFILES: { svg: true, svgFilters: true, html: true },
  ADD_TAGS: ["foreignObject"],
  HTML_INTEGRATION_POINTS: { foreignobject: true },
  // 允许 http(s)/mailto/tel 导航链接与 data/blob 资源；javascript: 等危险协议仍被过滤
  ALLOWED_URI_REGEXP:
    /^(?:(?:https?|mailto|tel|data|blob):|[^a-z]|[a-z+.-]+(?:[^a-z+.-:]|$))/i,
  // SVG path 的 `d` 是几何数据而非 URL；URI 正则会把 `M10...` 误判为非法协议导致路径被剥空（饼图/自由形状消失）
  ADD_URI_SAFE_ATTR: ["d"],
};

/**
 * 安全清洗 PPTX 缩略图 SVG
 */
export function sanitizePptxSvg(svg: string): string {
  return DOMPurify.sanitize(svg, PPTX_SVG_PURIFY_CONFIG) as unknown as string;
}
