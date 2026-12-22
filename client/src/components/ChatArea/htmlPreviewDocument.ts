/**
 * HTML 静态预览文档构建（对标 dsh basic-document）
 *
 * 静态模式要在浏览器加载任何资源之前完成清洗与限制：
 * - DOMPurify（WHOLE_DOCUMENT）移除脚本 / 事件属性 / javascript: 链接；
 * - 去掉 href / xlink:href，静态预览不可点击跳转；
 * - 在 <head> 首位插入限制性 CSP：禁脚本、禁网络、禁表单/嵌套框架，
 *   仅允许内联样式与 data: 资源。
 */
import DOMPurify from "dompurify";

export const HTML_PREVIEW_STATIC_CSP =
  "default-src 'none'; script-src 'none'; style-src 'unsafe-inline'; img-src data:; font-src data:; media-src data:; connect-src 'none'; frame-src 'none'; form-action 'none'; base-uri 'none'";

const STATIC_FORBID_TAGS = [
  "noscript",
  "base",
  "link",
  "meta",
  "iframe",
  "frame",
  "object",
  "embed",
  "set",
  "animate",
  "animateMotion",
  "animateTransform",
];

export interface StaticHtmlRestrictions {
  /** 被静态模式禁用的脚本数量 */
  scripts: number;
  /** 被静态模式禁用的外部/相对资源数量（样式表、图片、框架等） */
  resources: number;
}

const RESOURCE_SELECTOR = "link[href], img[src], iframe[src], object[data], embed[src], video[src], audio[src]";

function isInlineResource(value: string): boolean {
  return /^(?:data|blob):/i.test(value.trim());
}

/** 统计原始 HTML 中会被静态安全模式禁用的脚本与外部/相对资源（仅用于提示） */
export function summarizeStaticHtmlRestrictions(
  rawHtml: string,
): StaticHtmlRestrictions {
  const doc = new DOMParser().parseFromString(rawHtml, "text/html");
  const scripts = doc.querySelectorAll("script").length;
  let resources = 0;
  doc.querySelectorAll(RESOURCE_SELECTOR).forEach((node) => {
    const value =
      node.getAttribute("src") ??
      node.getAttribute("href") ??
      node.getAttribute("data") ??
      "";
    if (value && !isInlineResource(value)) resources += 1;
  });
  return { scripts, resources };
}

/**
 * 清洗原始 HTML 并生成带限制性 CSP 的完整静态文档。
 * 返回可直接交给 iframe srcDoc 的字符串。
 */
export function buildStaticHtmlDocument(rawHtml: string): string {
  const clean = DOMPurify.sanitize(rawHtml, {
    WHOLE_DOCUMENT: true,
    FORBID_TAGS: STATIC_FORBID_TAGS,
    FORBID_ATTR: ["href", "xlink:href"],
  }) as unknown as string;
  const parsed = new DOMParser().parseFromString(clean, "text/html");
  const policy = parsed.createElement("meta");
  policy.setAttribute("http-equiv", "Content-Security-Policy");
  policy.setAttribute("content", HTML_PREVIEW_STATIC_CSP);
  parsed.head.prepend(policy);
  return `<!doctype html>${parsed.documentElement.outerHTML}`;
}
