/**
 * DOCX 样式模型（styles.xml 解析 + 属性继承 + CSS 输出）。
 *
 * 页眉页脚（docxChrome）与正文（docxBodyStyle）共用，避免两套样式解析漂移。
 * 继承优先级：直接属性 > 字符样式 > 段落标记 rPr > 段落样式 > docDefaults。
 */

export interface DocxStyleDef {
  basedOn?: string;
  pPr?: Element;
  rPr?: Element;
  tblPr?: Element;
}

export interface DocxStyleSheet {
  paragraphStyles: Map<string, DocxStyleDef>;
  characterStyles: Map<string, DocxStyleDef>;
  tableStyles: Map<string, DocxStyleDef>;
  /** 编号样式（w:type="numbering"）→ 其 pPr/numPr/numId */
  numberingStyles: Map<string, string>;
  defaultPPr?: Element;
  defaultRPr?: Element;
}

export function attrOf(el: Element, localName: string): string | undefined {
  for (const attr of Array.from(el.attributes)) {
    if (attr.localName === localName || attr.name.endsWith(`:${localName}`)) {
      return attr.value;
    }
  }
  return undefined;
}

export function readXmlTagAttr(
  tag: string,
  localName: string,
): string | undefined {
  const re = new RegExp(`(?:^|\\s)(?:[\\w-]+:)?${localName}="([^"]*)"`);
  return re.exec(tag)?.[1];
}

export function isEnabledProp(el: Element | null): boolean {
  if (!el) return false;
  const val = attrOf(el, "val");
  return val !== "0" && val !== "false";
}

export function childElement(
  parent: Element | null | undefined,
  localName: string,
): Element | undefined {
  if (!parent) return undefined;
  return Array.from(parent.children).find(
    (child) => child.localName === localName,
  );
}

export function findProperty(
  sources: Array<Element | null | undefined>,
  localName: string,
): Element | undefined {
  for (const source of sources) {
    const child = childElement(source, localName);
    if (child) return child;
  }
  return undefined;
}

export const EMPTY_DOCX_STYLE_SHEET: DocxStyleSheet = {
  paragraphStyles: new Map(),
  characterStyles: new Map(),
  tableStyles: new Map(),
  numberingStyles: new Map(),
};

export function parseDocxStyles(xml: string | undefined): DocxStyleSheet {
  const sheet: DocxStyleSheet = {
    paragraphStyles: new Map(),
    characterStyles: new Map(),
    tableStyles: new Map(),
    numberingStyles: new Map(),
  };
  if (!xml) return sheet;
  try {
    const doc = new DOMParser().parseFromString(xml, "application/xml");
    if (doc.getElementsByTagName("parsererror").length > 0) return sheet;
    const docDefaults = doc.getElementsByTagNameNS("*", "docDefaults")[0];
    if (docDefaults) {
      const pPrDefault = docDefaults.getElementsByTagNameNS("*", "pPrDefault")[0];
      const rPrDefault = docDefaults.getElementsByTagNameNS("*", "rPrDefault")[0];
      sheet.defaultPPr = pPrDefault ? childElement(pPrDefault, "pPr") : undefined;
      sheet.defaultRPr = rPrDefault ? childElement(rPrDefault, "rPr") : undefined;
    }
    for (const styleEl of Array.from(
      doc.getElementsByTagNameNS("*", "style"),
    )) {
      const type = attrOf(styleEl, "type");
      if (
        type !== "paragraph" &&
        type !== "character" &&
        type !== "table" &&
        type !== "numbering"
      ) {
        continue;
      }
      const styleId = attrOf(styleEl, "styleId");
      if (!styleId) continue;
      if (type === "numbering") {
        const pPr = childElement(styleEl, "pPr");
        const numPr = childElement(pPr, "numPr");
        const numIdEl = childElement(numPr, "numId");
        const numId = numIdEl ? attrOf(numIdEl, "val") : undefined;
        if (numId) sheet.numberingStyles.set(styleId, numId);
        continue;
      }
      const basedOnEl = childElement(styleEl, "basedOn");
      const def: DocxStyleDef = {
        basedOn: basedOnEl ? attrOf(basedOnEl, "val") : undefined,
        pPr: childElement(styleEl, "pPr"),
        rPr: childElement(styleEl, "rPr"),
        ...(type === "table"
          ? { tblPr: childElement(styleEl, "tblPr") }
          : {}),
      };
      if (type === "paragraph") sheet.paragraphStyles.set(styleId, def);
      else if (type === "character") sheet.characterStyles.set(styleId, def);
      else sheet.tableStyles.set(styleId, def);
    }
  } catch {
    // @ignore-catch — styles.xml 损坏时不影响基础渲染
  }
  return sheet;
}

export function collectStyleChain(
  styleId: string | undefined,
  styles: Map<string, DocxStyleDef>,
): DocxStyleDef[] {
  const chain: DocxStyleDef[] = [];
  const seen = new Set<string>();
  let current = styleId;
  while (current && !seen.has(current) && chain.length < 12) {
    seen.add(current);
    const def = styles.get(current);
    if (!def) break;
    chain.push(def);
    current = def.basedOn;
  }
  return chain;
}

export function paragraphPropertySources(
  pPr: Element | undefined,
  paragraphStyleChain: DocxStyleDef[],
  styles: DocxStyleSheet,
): Array<Element | null | undefined> {
  return [
    pPr,
    ...paragraphStyleChain.map((style) => style.pPr),
    styles.defaultPPr,
  ];
}

const WORD_HIGHLIGHT_COLORS: Record<string, string> = {
  yellow: "#FFFF00",
  green: "#00FF00",
  cyan: "#00FFFF",
  magenta: "#FF00FF",
  blue: "#0000FF",
  red: "#FF0000",
  darkBlue: "#000080",
  darkCyan: "#008080",
  darkGreen: "#008000",
  darkMagenta: "#800080",
  darkRed: "#800000",
  darkYellow: "#808000",
  darkGray: "#808080",
  lightGray: "#C0C0C0",
  black: "#000000",
  white: "#FFFFFF",
};

export function borderCssStyle(val: string): string {
  const lower = val.toLowerCase();
  if (lower === "none" || lower === "nil") return "";
  if (lower.includes("double")) return "double";
  if (lower.includes("dot")) return "dotted";
  if (lower.includes("dash")) return "dashed";
  return "solid";
}

export function borderSideCss(borderEl: Element): string | null {
  const val = attrOf(borderEl, "val") ?? "single";
  const cssStyle = borderCssStyle(val);
  if (!cssStyle) return null;
  const sz = Number(attrOf(borderEl, "sz") ?? 4);
  const width = Number.isFinite(sz) && sz > 0
    ? Math.max(1, Math.round((sz / 6) * 100) / 100)
    : 1;
  const colorRaw = attrOf(borderEl, "color");
  const color =
    colorRaw && /^[0-9a-fA-F]{6}$/.test(colorRaw)
      ? `#${colorRaw}`
      : "#000000";
  return `${width}px ${cssStyle} ${color}`;
}

export function resolveDocxAlign(
  sources: Array<Element | null | undefined>,
): "center" | "right" | "justify" | undefined {
  const jc = findProperty(sources, "jc");
  const alignRaw = jc ? attrOf(jc, "val") : undefined;
  if (alignRaw === "center") return "center";
  if (alignRaw === "right" || alignRaw === "end") return "right";
  if (alignRaw === "both" || alignRaw === "distribute") return "justify";
  return undefined;
}

/** 解析段落边框/间距/行距/缩进/底纹为 CSS 片段（含样式继承链） */
export function parseParagraphStyleParts(
  sources: Array<Element | null | undefined>,
): string[] {
  const parts: string[] = [];
  const pBdr = findProperty(sources, "pBdr");
  if (pBdr) {
    for (const side of ["top", "right", "bottom", "left"] as const) {
      const borderEl = Array.from(pBdr.children).find(
        (child) => child.localName === side,
      );
      if (!borderEl) continue;
      const css = borderSideCss(borderEl);
      if (!css) continue;
      parts.push(`border-${side}:${css}`);
      const space = Number(attrOf(borderEl, "space"));
      if (Number.isFinite(space) && space > 0) {
        parts.push(
          `padding-${side}:${Math.round(space * (96 / 72) * 10) / 10}px`,
        );
      }
    }
  }
  const spacing = findProperty(sources, "spacing");
  if (spacing) {
    const before = Number(attrOf(spacing, "before"));
    const after = Number(attrOf(spacing, "after"));
    if (Number.isFinite(before) && before > 0) {
      parts.push(`margin-top:${Math.round((before / 15) * 10) / 10}px`);
    }
    if (Number.isFinite(after) && after > 0) {
      parts.push(`margin-bottom:${Math.round((after / 15) * 10) / 10}px`);
    }
    const lineRaw = Number(attrOf(spacing, "line"));
    const lineRule = (attrOf(spacing, "lineRule") ?? "auto").toLowerCase();
    if (Number.isFinite(lineRaw) && lineRaw > 0) {
      if (lineRule === "exact" || lineRule === "atleast") {
        parts.push(`line-height:${Math.round((lineRaw / 15) * 10) / 10}px`);
      } else {
        parts.push(`line-height:${Math.round((lineRaw / 240) * 100) / 100}`);
      }
    }
  }
  const ind = findProperty(sources, "ind");
  if (ind) {
    const leftRaw = Number(attrOf(ind, "left") ?? attrOf(ind, "start"));
    const rightRaw = Number(attrOf(ind, "right") ?? attrOf(ind, "end"));
    const firstLineRaw = Number(attrOf(ind, "firstLine"));
    const hangingRaw = Number(attrOf(ind, "hanging"));
    const leftChars = Number(
      attrOf(ind, "leftChars") ?? attrOf(ind, "startChars"),
    );
    const rightChars = Number(
      attrOf(ind, "rightChars") ?? attrOf(ind, "endChars"),
    );
    const firstLineChars = Number(attrOf(ind, "firstLineChars"));
    const hangingChars = Number(attrOf(ind, "hangingChars"));
    const toPx = (value: number) => Math.round((value / 15) * 10) / 10;
    const toEm = (value: number) => Math.round((value / 100) * 100) / 100;
    if (Number.isFinite(leftRaw) && leftRaw > 0) {
      parts.push(`margin-left:${toPx(leftRaw)}px`);
    } else if (Number.isFinite(leftChars) && leftChars > 0) {
      parts.push(`margin-left:${toEm(leftChars)}em`);
    }
    if (Number.isFinite(rightRaw) && rightRaw > 0) {
      parts.push(`margin-right:${toPx(rightRaw)}px`);
    } else if (Number.isFinite(rightChars) && rightChars > 0) {
      parts.push(`margin-right:${toEm(rightChars)}em`);
    }
    if (Number.isFinite(hangingRaw) && hangingRaw > 0) {
      parts.push(`text-indent:-${toPx(hangingRaw)}px`);
    } else if (Number.isFinite(hangingChars) && hangingChars > 0) {
      parts.push(`text-indent:-${toEm(hangingChars)}em`);
    } else if (Number.isFinite(firstLineRaw) && firstLineRaw > 0) {
      parts.push(`text-indent:${toPx(firstLineRaw)}px`);
    } else if (Number.isFinite(firstLineChars) && firstLineChars > 0) {
      parts.push(`text-indent:${toEm(firstLineChars)}em`);
    }
  }
  const shd = findProperty(sources, "shd");
  if (shd) {
    const fill = attrOf(shd, "fill");
    if (fill && /^[0-9a-fA-F]{6}$/.test(fill)) {
      parts.push(`background-color:#${fill}`);
    }
  }
  return parts;
}

/** 计算 run 的最终 CSS 列表（run 直接属性 > 字符样式 > 段落标记 rPr > 段落样式 > docDefaults） */
export function resolveDocxRunStyles(
  rEl: Element,
  pCtx: { pPr: Element | undefined; paragraphStyleChain: DocxStyleDef[] },
  styles: DocxStyleSheet,
): string[] {
  const rPr = childElement(rEl, "rPr");
  const rStyleEl = childElement(rPr, "rStyle");
  const characterStyleChain = collectStyleChain(
    rStyleEl ? attrOf(rStyleEl, "val") : undefined,
    styles.characterStyles,
  );
  const rPrSources: Array<Element | null | undefined> = [
    rPr,
    ...characterStyleChain.map((style) => style.rPr),
    childElement(pCtx.pPr, "rPr"),
    ...pCtx.paragraphStyleChain.map((style) => style.rPr),
    styles.defaultRPr,
  ];
  const out: string[] = [];
  const find = (name: string) => findProperty(rPrSources, name) ?? null;
  if (isEnabledProp(find("b"))) out.push("font-weight:700");
  if (isEnabledProp(find("i"))) out.push("font-style:italic");
  const u = find("u");
  const uVal = u ? attrOf(u, "val") : undefined;
  const decorations: string[] = [];
  if (u && uVal !== "none" && isEnabledProp(u)) decorations.push("underline");
  if (isEnabledProp(find("strike")) || isEnabledProp(find("dstrike"))) {
    decorations.push("line-through");
  }
  if (decorations.length > 0) {
    out.push(`text-decoration:${decorations.join(" ")}`);
  }
  if (isEnabledProp(find("caps"))) out.push("text-transform:uppercase");
  if (isEnabledProp(find("smallCaps"))) out.push("font-variant:small-caps");
  const vertAlign = find("vertAlign");
  const vertVal = vertAlign ? attrOf(vertAlign, "val") : undefined;
  if (vertVal === "superscript") out.push("vertical-align:super");
  else if (vertVal === "subscript") out.push("vertical-align:sub");
  const sz = find("sz");
  const szVal = sz ? Number(attrOf(sz, "val")) : Number.NaN;
  if (Number.isFinite(szVal) && szVal > 0) {
    out.push(`font-size:${Math.round((szVal / 2) * (96 / 72) * 10) / 10}px`);
  }
  const rFonts = find("rFonts");
  if (rFonts) {
    const font =
      attrOf(rFonts, "eastAsia") ?? attrOf(rFonts, "ascii") ?? attrOf(rFonts, "hAnsi");
    if (font) {
      const safeFont = font.replace(/["'<>;{}]/g, "");
      out.push(`font-family:'${safeFont}', 'Microsoft YaHei', sans-serif`);
    }
  }
  const color = find("color");
  const colorVal = color ? attrOf(color, "val") : undefined;
  if (colorVal && /^[0-9a-fA-F]{6}$/.test(colorVal)) {
    out.push(`color:#${colorVal}`);
  }
  const highlight = find("highlight");
  const highlightVal = highlight ? attrOf(highlight, "val") : undefined;
  const highlightColor = highlightVal
    ? WORD_HIGHLIGHT_COLORS[highlightVal]
    : undefined;
  if (highlightColor) {
    out.push(`background-color:${highlightColor}`);
  } else {
    const rShd = find("shd");
    const fill = rShd ? attrOf(rShd, "fill") : undefined;
    if (fill && /^[0-9a-fA-F]{6}$/.test(fill)) {
      out.push(`background-color:#${fill}`);
    }
  }
  return out;
}
