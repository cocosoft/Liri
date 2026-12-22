/**
 * DOCX 标题大纲提取与锚点注入
 *
 * 从清洗后的正文 HTML 中提取 h1–h6，生成稳定 id（docx-heading-N）供侧边大纲跳转；
 * 空标题忽略。重复调用结果一致（按出现顺序重设同一批 id）。
 */

export interface DocxHeading {
  id: string;
  level: number;
  text: string;
}

export interface DocxOutlineResult {
  html: string;
  headings: DocxHeading[];
}

export interface DocxHeadingPosition {
  id: string;
  /** 相对滚动容器视口顶部的偏移（px），负值表示已滚过 */
  top: number;
}

/**
 * 根据当前滚动位置选出激活标题：
 * 取 top <= viewportTop + offset 的最后一个标题（即视口顶部最近滚过的标题）；
 * 全部在下方时回退第一个标题；无标题返回 null。
 */
export function pickActiveDocxHeading(
  headings: readonly DocxHeadingPosition[],
  viewportTop: number,
  offset = 64,
): string | null {
  if (headings.length === 0) return null;
  const threshold = viewportTop + offset;
  let active = headings[0]!.id;
  for (const heading of headings) {
    if (heading.top <= threshold) active = heading.id;
  }
  return active;
}

export function buildDocxOutline(rawHtml: string): DocxOutlineResult {
  const doc = new DOMParser().parseFromString(
    `<div id="docx-outline-root">${rawHtml}</div>`,
    "text/html",
  );
  const root = doc.getElementById("docx-outline-root");
  const headings: DocxHeading[] = [];
  if (!root) return { html: rawHtml, headings };

  root.querySelectorAll<HTMLElement>("h1, h2, h3, h4, h5, h6").forEach((node) => {
    const text = (node.textContent ?? "").trim();
    if (!text) return;
    const id = `docx-heading-${headings.length + 1}`;
    node.setAttribute("id", id);
    headings.push({ id, level: Number(node.tagName.slice(1)), text });
  });

  return { html: root.innerHTML, headings };
}
