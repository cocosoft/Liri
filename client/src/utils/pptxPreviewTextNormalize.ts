/**
 * PPTX 预览规范化：文本/列表/颜色/预设样式子模块（自 pptxPreviewNormalize.ts 拆出，保持 <2000 行门禁）。
 * 仅在客户端预览前做 XML/DOM 规范化，不写回磁盘。
 */
export function xmlLocalChild(parent: Element, localName: string): Element | undefined {
  return Array.from(parent.children).find(
    (child) => child.localName === localName,
  );
}

export function xmlAttr(el: Element, name: string): string | undefined {
  for (const attr of Array.from(el.attributes)) {
    if (attr.localName === name || attr.name === name) return attr.value;
  }
  return undefined;
}

export interface PlaceholderTextStyles {
  title: Element[];
  body: Element[];
  other: Element[];
}

export interface SlideNormalizeContext {
  resolveTarget: (rid: string) => string | undefined;
  getFileText: (path: string) => string | undefined;
  themeColors?: Record<string, string>;
  themeFonts?: ThemeFonts;
  defaultFontSize?: string;
  placeholderTextStyles?: PlaceholderTextStyles;
  slideNumber?: number;
}

export const COLOR_NORMALIZE_PATTERN =
  /<(?:[\w-]+:)?(?:lumMod|lumOff|satMod|satOff|tint|shade|sysClr|schemeClr)\b/;
const COLOR_NODE_NAMES = new Set(["srgbClr", "schemeClr", "sysClr"]);
const SUPPORTED_COLOR_TRANSFORMS = new Set([
  "lumMod",
  "lumOff",
  "satMod",
  "satOff",
  "tint",
  "shade",
]);
const WINDOW_SYS_COLORS: Record<string, string> = {
  window: "#FFFFFF",
  windowText: "#000000",
  buttonFace: "#F0F0F0",
  buttonText: "#000000",
  grayText: "#808080",
  highlight: "#0066CC",
  highlightText: "#FFFFFF",
};
const SCHEME_COLOR_ALIASES: Record<string, string> = {
  tx1: "dk1",
  bg1: "lt1",
  tx2: "dk2",
  bg2: "lt2",
  dark1: "dk1",
  light1: "lt1",
  dark2: "dk2",
  light2: "lt2",
};

type RgbColor = [number, number, number];

function parseHexColor(hex: string): RgbColor | null {
  const match = /^#?([0-9a-fA-F]{6})$/.exec(hex.trim());
  if (!match) return null;
  const value = Number.parseInt(match[1]!, 16);
  return [(value >> 16) & 255, (value >> 8) & 255, value & 255];
}

function clampChannel(value: number): number {
  return Math.max(0, Math.min(255, Math.round(value)));
}

function clampUnit(value: number): number {
  return Math.max(0, Math.min(1, value));
}

function rgbToHsl(rgb: RgbColor): RgbColor {
  const r = rgb[0] / 255;
  const g = rgb[1] / 255;
  const b = rgb[2] / 255;
  const max = Math.max(r, g, b);
  const min = Math.min(r, g, b);
  const l = (max + min) / 2;
  let h = 0;
  let s = 0;
  if (max !== min) {
    const d = max - min;
    s = l > 0.5 ? d / (2 - max - min) : d / (max + min);
    if (max === r) h = (g - b) / d + (g < b ? 6 : 0);
    else if (max === g) h = (b - r) / d + 2;
    else h = (r - g) / d + 4;
    h /= 6;
  }
  return [h, s, l];
}

function hueToChannel(p: number, q: number, t: number): number {
  let tt = t;
  if (tt < 0) tt += 1;
  if (tt > 1) tt -= 1;
  if (tt < 1 / 6) return p + (q - p) * 6 * tt;
  if (tt < 1 / 2) return q;
  if (tt < 2 / 3) return p + (q - p) * (2 / 3 - tt) * 6;
  return p;
}

function hslToRgb(hsl: RgbColor): RgbColor {
  const [h, s, l] = hsl;
  if (s === 0) {
    const gray = clampChannel(l * 255);
    return [gray, gray, gray];
  }
  const q = l < 0.5 ? l * (1 + s) : l + s - l * s;
  const p = 2 * l - q;
  return [
    clampChannel(hueToChannel(p, q, h + 1 / 3) * 255),
    clampChannel(hueToChannel(p, q, h) * 255),
    clampChannel(hueToChannel(p, q, h - 1 / 3) * 255),
  ];
}

function applyColorTransform(
  rgb: RgbColor,
  tag: string,
  ratio: number,
): RgbColor {
  if (tag === "tint") {
    const k = clampUnit(ratio);
    return [
      clampChannel(rgb[0] * k + 255 * (1 - k)),
      clampChannel(rgb[1] * k + 255 * (1 - k)),
      clampChannel(rgb[2] * k + 255 * (1 - k)),
    ];
  }
  if (tag === "shade") {
    const k = clampUnit(ratio);
    return [
      clampChannel(rgb[0] * k),
      clampChannel(rgb[1] * k),
      clampChannel(rgb[2] * k),
    ];
  }
  const [h, s, l] = rgbToHsl(rgb);
  if (tag === "lumMod") return hslToRgb([h, s, clampUnit(l * ratio)]);
  if (tag === "lumOff") return hslToRgb([h, s, clampUnit(l + ratio)]);
  if (tag === "satMod") return hslToRgb([h, clampUnit(s * ratio), l]);
  if (tag === "satOff") return hslToRgb([h, clampUnit(s + ratio), l]);
  return rgb;
}

function rgbToHex(rgb: RgbColor): string {
  return rgb
    .map((channel) => clampChannel(channel).toString(16).padStart(2, "0"))
    .join("")
    .toUpperCase();
}

/**
 * 把颜色元素（srgbClr/schemeClr/sysClr）上的 lumMod/lumOff/tint/shade 等
 * 算子烘焙为具体 srgbClr，并解析 pptx-viewer 不支持的 sysClr；
 * 同时按部件所属母版链主题把 schemeClr 固化为 srgbClr（pptx-viewer 全局只用单一主题，
 * 多母版/多主题演示文稿会取错主题色，如 deck1 第13页紫色圆柱被画成蓝色）。
 * 保留 alpha 子节点；含不支持的算子时原样保留。
 */
export function normalizeColorTransforms(
  doc: Document,
  themeColors: Record<string, string>,
): boolean {
  let changed = false;
  const elements = Array.from(doc.getElementsByTagName("*")).filter((el) =>
    COLOR_NODE_NAMES.has(el.localName),
  );
  for (const el of elements) {
    const children = Array.from(el.children);
    const transforms = children.filter((child) => child.localName !== "alpha");
    const isSysColor = el.localName === "sysClr";
    const isSchemeColor = el.localName === "schemeClr";
    if (transforms.length === 0 && !isSysColor && !isSchemeColor) continue;
    if (
      transforms.some((child) => !SUPPORTED_COLOR_TRANSFORMS.has(child.localName))
    ) {
      continue;
    }
    let baseHex: string | undefined;
    if (el.localName === "srgbClr") {
      const val = xmlAttr(el, "val");
      baseHex = val ? `#${val}` : undefined;
    } else if (el.localName === "schemeClr") {
      const val = xmlAttr(el, "val") ?? "";
      baseHex = themeColors[val] ?? themeColors[SCHEME_COLOR_ALIASES[val] ?? ""];
    } else {
      const lastClr = xmlAttr(el, "lastClr");
      baseHex = lastClr
        ? `#${lastClr}`
        : WINDOW_SYS_COLORS[xmlAttr(el, "val") ?? ""];
    }
    if (!baseHex) continue;
    const initial = parseHexColor(baseHex);
    if (!initial) continue;
    const resolvedTransforms: Array<readonly [string, number]> = [];
    let valid = true;
    for (const child of transforms) {
      const val = Number(xmlAttr(child, "val"));
      if (!Number.isFinite(val)) {
        valid = false;
        break;
      }
      resolvedTransforms.push([child.localName, val / 100000]);
    }
    if (!valid) continue;
    let color = initial;
    for (const [tag, ratio] of resolvedTransforms) {
      color = applyColorTransform(color, tag, ratio);
    }
    if (!el.parentNode) continue;
    const replacement = doc.createElementNS(
      el.namespaceURI ?? "",
      el.nodeName.replace(/[^:]+$/, "srgbClr"),
    );
    replacement.setAttribute("val", rgbToHex(color));
    for (const child of children) {
      if (child.localName === "alpha") {
        replacement.appendChild(child.cloneNode(true));
      }
    }
    el.parentNode.replaceChild(replacement, el);
    changed = true;
  }
  return changed;
}

export function parseThemeColorScheme(xml: string): Record<string, string> {
  const colors: Record<string, string> = {};
  const doc = new DOMParser().parseFromString(xml, "application/xml");
  if (doc.getElementsByTagName("parsererror").length > 0) return colors;
  const scheme = doc.getElementsByTagNameNS("*", "clrScheme")[0];
  if (!scheme) return colors;
  for (const entry of Array.from(scheme.children)) {
    const srgb = xmlLocalChild(entry, "srgbClr");
    const sys = xmlLocalChild(entry, "sysClr");
    let hex: string | undefined;
    if (srgb) {
      const val = xmlAttr(srgb, "val");
      if (val) hex = `#${val}`;
    } else if (sys) {
      const lastClr = xmlAttr(sys, "lastClr");
      hex = lastClr
        ? `#${lastClr}`
        : WINDOW_SYS_COLORS[xmlAttr(sys, "val") ?? ""];
    }
    if (hex && parseHexColor(hex)) colors[entry.localName] = hex;
  }
  for (const [alias, target] of Object.entries(SCHEME_COLOR_ALIASES)) {
    if (!colors[alias] && colors[target]) colors[alias] = colors[target];
  }
  return colors;
}

interface ThemeFontSet {
  latin?: string;
  ea?: string;
  cs?: string;
  hans?: string;
}

export interface ThemeFonts {
  major: ThemeFontSet;
  minor: ThemeFontSet;
}

/** 解析主题字体方案；pptx-viewer 只读全局首个主题的 latin，多主题文稿会取错字体 */
export function parseThemeFontScheme(xml: string): ThemeFonts | undefined {
  const doc = new DOMParser().parseFromString(xml, "application/xml");
  if (doc.getElementsByTagName("parsererror").length > 0) return undefined;
  const scheme = doc.getElementsByTagNameNS("*", "fontScheme")[0];
  if (!scheme) return undefined;
  const collect = (groupName: string): ThemeFontSet => {
    const group = xmlLocalChild(scheme, groupName);
    if (!group) return {};
    const pick = (childName: string): string | undefined => {
      const child = xmlLocalChild(group, childName);
      const typeface = child ? xmlAttr(child, "typeface") : undefined;
      return typeface || undefined;
    };
    let hans: string | undefined;
    for (const child of Array.from(group.children)) {
      if (
        child.localName === "font" &&
        xmlAttr(child, "script") === "Hans"
      ) {
        hans = xmlAttr(child, "typeface") || undefined;
      }
    }
    return { latin: pick("latin"), ea: pick("ea"), cs: pick("cs"), hans };
  };
  return { major: collect("majorFont"), minor: collect("minorFont") };
}

const THEME_FONT_REF_PATTERN = /^\+(mj|mn)-(lt|ea|cs)$/;

/** 把 run/lstStyle 里的 `+mn-lt/+mj-ea` 等主题字体引用固化为所属母版主题的实际字体名 */
export function normalizeThemeFontReferences(
  doc: Document,
  fonts: ThemeFonts,
): boolean {
  let changed = false;
  for (const tag of ["latin", "ea", "cs", "sym"]) {
    for (const el of Array.from(doc.getElementsByTagNameNS("*", tag))) {
      const typeface = xmlAttr(el, "typeface");
      const match = typeface ? THEME_FONT_REF_PATTERN.exec(typeface) : null;
      if (!match) continue;
      const group = match[1] === "mj" ? fonts.major : fonts.minor;
      const target =
        match[2] === "lt"
          ? group.latin
          : match[2] === "ea"
            ? group.ea || group.hans || group.latin
            : group.cs;
      if (!target) continue;
      el.setAttribute("typeface", target);
      changed = true;
    }
  }
  return changed;
}

/**
 * PowerPoint 2016+ 常把矢量图标存为 SVG 并提供位图回退：
 * `<a:blip r:embed="rIdPNG"><a:extLst>…<asvg:svgBlip r:embed="rIdSVG"/>…</a:extLst></a:blip>`。
 * pptx-viewer 只读 `r:embed`，而导出包里的位图回退可能是 0 字节（空图被移除、图标消失）；
 * 预览里优先改用 svgBlip 的 SVG 源。
 */

const PARAGRAPH_LEVEL_ATTRS = ["algn", "marL", "marR", "indent"];
const PARAGRAPH_LEVEL_CHILD_GROUPS: Array<{
  categories: string[];
  names: string[];
}> = [
  { categories: ["lnSpc"], names: ["lnSpc"] },
  { categories: ["spcBef"], names: ["spcBef"] },
  { categories: ["spcAft"], names: ["spcAft"] },
  { categories: ["buClrTx", "buClr"], names: ["buClrTx", "buClr"] },
  { categories: ["buFontTx", "buFont"], names: ["buFontTx", "buFont"] },
  {
    categories: ["buSzTx", "buSzPct", "buSzPts"],
    names: ["buSzTx", "buSzPct", "buSzPts"],
  },
  { categories: ["buNone", "buChar", "buAutoNum"], names: ["buNone", "buChar", "buAutoNum"] },
];
const RUN_LEVEL_ATTRS = [
  "sz",
  "b",
  "i",
  "u",
  "strike",
  "baseline",
  "spc",
  "cap",
];
const RUN_FILL_CATEGORIES = [
  "solidFill",
  "gradFill",
  "noFill",
  "pattFill",
  "blipFill",
];
const RUN_LEVEL_CHILD_GROUPS: Array<{
  categories: string[];
  names: string[];
}> = [
  { categories: RUN_FILL_CATEGORIES, names: RUN_FILL_CATEGORIES },
  { categories: ["latin"], names: ["latin"] },
  { categories: ["ea"], names: ["ea"] },
  { categories: ["cs"], names: ["cs"] },
  { categories: ["sym"], names: ["sym"] },
  { categories: ["highlight"], names: ["highlight"] },
  { categories: ["effectLst"], names: ["effectLst"] },
  { categories: ["ln"], names: ["ln"] },
];

function hasAnyChild(element: Element, names: string[]): boolean {
  return Array.from(element.children).some((child) =>
    names.includes(child.localName),
  );
}

function findSourceChild(
  sourcesFromHighToLow: Element[],
  names: string[],
): Element | undefined {
  for (const source of sourcesFromHighToLow) {
    const match = Array.from(source.children).find((child) =>
      names.includes(child.localName),
    );
    if (match) return match;
  }
  return undefined;
}

const DEFAULT_RUN_FONTS_MINOR =
  '<a:latin typeface="+mn-lt"/><a:ea typeface="+mn-ea"/><a:cs typeface="+mn-cs"/>';
const DEFAULT_RUN_FONTS_MAJOR =
  '<a:latin typeface="+mj-lt"/><a:ea typeface="+mj-ea"/><a:cs typeface="+mj-cs"/>';
const DEFAULT_TITLE_LEVELS_XML = `<a:lvl1pPr><a:defRPr sz="4400">${DEFAULT_RUN_FONTS_MAJOR}</a:defRPr></a:lvl1pPr>`;
const DEFAULT_BODY_LEVELS_XML = `
<a:lvl1pPr marL="228600" indent="-228600"><a:lnSpc><a:spcPct val="120000"/></a:lnSpc><a:buFont typeface="Arial"/><a:buChar char="•"/><a:defRPr sz="2800">${DEFAULT_RUN_FONTS_MINOR}</a:defRPr></a:lvl1pPr>
<a:lvl2pPr marL="457200" indent="-228600"><a:lnSpc><a:spcPct val="120000"/></a:lnSpc><a:buFont typeface="Arial"/><a:buChar char="–"/><a:defRPr sz="2400">${DEFAULT_RUN_FONTS_MINOR}</a:defRPr></a:lvl2pPr>
<a:lvl3pPr marL="685800" indent="-228600"><a:lnSpc><a:spcPct val="120000"/></a:lnSpc><a:buFont typeface="Arial"/><a:buChar char="▪"/><a:defRPr sz="2000">${DEFAULT_RUN_FONTS_MINOR}</a:defRPr></a:lvl3pPr>
<a:lvl4pPr marL="914400" indent="-228600"><a:lnSpc><a:spcPct val="120000"/></a:lnSpc><a:buFont typeface="Arial"/><a:buChar char="•"/><a:defRPr sz="1800">${DEFAULT_RUN_FONTS_MINOR}</a:defRPr></a:lvl4pPr>
<a:lvl5pPr marL="1143000" indent="-228600"><a:lnSpc><a:spcPct val="120000"/></a:lnSpc><a:buFont typeface="Arial"/><a:buChar char="•"/><a:defRPr sz="1600">${DEFAULT_RUN_FONTS_MINOR}</a:defRPr></a:lvl5pPr>`;
const DEFAULT_OTHER_LEVELS_XML = `<a:lvl1pPr><a:defRPr sz="1800">${DEFAULT_RUN_FONTS_MINOR}</a:defRPr></a:lvl1pPr>`;

const placeholderDefaultLevelCache = new Map<string, Element[]>();

function parseDrawingMlLevels(markup: string, namespace: string): Element[] {
  const doc = new DOMParser().parseFromString(
    `<root xmlns:a="${namespace}">${markup}</root>`,
    "application/xml",
  );
  if (doc.getElementsByTagName("parsererror").length > 0) return [];
  return Array.from(doc.documentElement.children);
}

/** PowerPoint 内置的占位符默认文本样式（母版未声明 txStyles 时仍会生效） */
function placeholderDefaultLevels(
  group: keyof PlaceholderTextStyles,
  namespace: string,
): Element[] {
  const cacheKey = `${group}\u0000${namespace}`;
  const cached = placeholderDefaultLevelCache.get(cacheKey);
  if (cached) return cached;
  const markup =
    group === "title"
      ? DEFAULT_TITLE_LEVELS_XML
      : group === "body"
        ? DEFAULT_BODY_LEVELS_XML
        : DEFAULT_OTHER_LEVELS_XML;
  const levels = parseDrawingMlLevels(markup, namespace);
  placeholderDefaultLevelCache.set(cacheKey, levels);
  return levels;
}

export function parseMasterTextStyles(xml: string): PlaceholderTextStyles | undefined {
  const doc = new DOMParser().parseFromString(xml, "application/xml");
  if (doc.getElementsByTagName("parsererror").length > 0) return undefined;
  const txStyles = doc.getElementsByTagNameNS("*", "txStyles")[0];
  if (!txStyles) return undefined;
  const collect = (name: string): Element[] => {
    const container = xmlLocalChild(txStyles, name);
    if (!container) return [];
    return Array.from(container.children).filter((child) =>
      /^lvl\d+pPr$/.test(child.localName),
    );
  };
  return {
    title: collect("titleStyle"),
    body: collect("bodyStyle"),
    other: collect("otherStyle"),
  };
}

function placeholderGroupForTxBody(
  txBody: Element,
): keyof PlaceholderTextStyles | null {
  const shape = txBody.parentElement;
  if (!shape || shape.localName !== "sp") return null;
  const nvSpPr = xmlLocalChild(shape, "nvSpPr");
  const nvPr = nvSpPr ? xmlLocalChild(nvSpPr, "nvPr") : undefined;
  const ph = nvPr ? xmlLocalChild(nvPr, "ph") : undefined;
  if (!ph) return null;
  const type = xmlAttr(ph, "type") ?? "obj";
  if (type === "title" || type === "ctrTitle") return "title";
  if (type === "body" || type === "subTitle" || type === "obj") return "body";
  return "other";
}

function levelElement(levels: Element[], level: number): Element | undefined {
  const name = `lvl${level + 1}pPr`;
  return levels.find((element) => element.localName === name);
}

export function cloneSourceIntoDoc(doc: Document, source: Element): Element {
  return source.ownerDocument === doc
    ? source.cloneNode(true) as Element
    : (doc.importNode(source, true) as Element);
}

/**
 * pptx-viewer 只解析 run 自身的 `<a:rPr>`，忽略 `<a:lstStyle>` 与段落 `<a:pPr>/<a:defRPr>`：
 * 很多版式把字号/加粗/颜色/字距/对齐/行距/项目符号写在两者上，导致文字样式整体丢失
 * （如编号 02 由 36pt 加粗缩成 24px 常规、徽章字号变大、文本不居中）。
 * 这里按 OOXML 继承优先级把有效属性具体化到段落与 run 上；
 * 占位符段落还会继承母版 txStyles 与 PowerPoint 内置默认级别样式。
 */
export function materializeListStyle(
  doc: Document,
  context?: SlideNormalizeContext,
): boolean {
  let changed = false;
  for (const txBody of Array.from(
    doc.getElementsByTagNameNS("*", "txBody"),
  )) {
    const placeholderGroup = placeholderGroupForTxBody(txBody);
    const drawingNamespace = txBody.getElementsByTagName("*")[0]?.namespaceURI;
    const inheritedLevelSources = (
      level: number,
    ): Element[] => {
      if (!placeholderGroup) return [];
      const sources: Element[] = [];
      const builtin = drawingNamespace
        ? levelElement(
            placeholderDefaultLevels(placeholderGroup, drawingNamespace),
            level,
          )
        : undefined;
      if (builtin) sources.push(builtin);
      const master = context?.placeholderTextStyles?.[placeholderGroup];
      const masterLevel = master ? levelElement(master, level) : undefined;
      if (masterLevel) sources.push(masterLevel);
      return sources;
    };
    const lstStyle = xmlLocalChild(txBody, "lstStyle");
    const defPPr = lstStyle ? xmlLocalChild(lstStyle, "defPPr") : undefined;
    for (const paragraph of Array.from(txBody.children)) {
      if (paragraph.localName !== "p") continue;
      let pPr = xmlLocalChild(paragraph, "pPr");
      const levelRaw = Number(
        (pPr ? xmlAttr(pPr, "lvl") : xmlAttr(paragraph, "lvl")) ?? "0",
      );
      const level = Number.isFinite(levelRaw) && levelRaw >= 0 ? levelRaw : 0;
      const lvlPPr = lstStyle
        ? xmlLocalChild(lstStyle, `lvl${level + 1}pPr`)
        : undefined;
      // 低→高优先级：占位符继承级别 → defPPr → lvlNpPr → 段落自身 pPr
      const paragraphSources = [
        ...inheritedLevelSources(level),
        defPPr,
        lvlPPr,
        pPr,
      ].filter((source): source is Element => Boolean(source));
      if (!pPr && paragraphSources.length > 0) {
        const created = doc.createElementNS(
          paragraph.namespaceURI ?? "",
          prefixedTagName(paragraph, "pPr"),
        );
        paragraph.insertBefore(created, paragraph.firstChild);
        pPr = created;
        changed = true;
      }
      if (pPr && paragraphSources.length > 0) {
        const highToLow = [...paragraphSources].reverse();
        for (const attr of PARAGRAPH_LEVEL_ATTRS) {
          if (xmlAttr(pPr, attr) !== undefined) continue;
          for (const source of highToLow) {
            const value = xmlAttr(source, attr);
            if (value === undefined) continue;
            pPr.setAttribute(attr, value);
            changed = true;
            break;
          }
        }
        // pptx-viewer 对 lvl>0 且缺少 marL 的段落默认缩进 lvl*36px，且 marL="0" 会被忽略；
        // 显式零缩进用极小正值占位，避免无项目符号的多级段落被凭空左缩进。
        if (level > 0 && xmlAttr(pPr, "marL") === "0") {
          pPr.setAttribute("marL", "1");
          changed = true;
        }
        for (const group of PARAGRAPH_LEVEL_CHILD_GROUPS) {
          if (hasAnyChild(pPr, group.categories)) continue;
          const source = findSourceChild(highToLow, group.names);
          if (!source) continue;
          const defRPr = xmlLocalChild(pPr, "defRPr");
          pPr.insertBefore(cloneSourceIntoDoc(doc, source), defRPr ?? null);
          changed = true;
        }
      }
      const defSources = paragraphSources
        .map((source) => xmlLocalChild(source, "defRPr"))
        .filter((source): source is Element => Boolean(source));
      if (defSources.length === 0) continue;
      const runSourcesHighToLow = [...defSources].reverse();
      for (const run of Array.from(paragraph.children)) {
        if (run.localName !== "r" && run.localName !== "fld") continue;
        let rPr = xmlLocalChild(run, "rPr");
        const needsAttrs = RUN_LEVEL_ATTRS.some((attr) => {
          if (rPr && xmlAttr(rPr, attr) !== undefined) return false;
          return runSourcesHighToLow.some(
            (source) => xmlAttr(source, attr) !== undefined,
          );
        });
        const needsChildren = RUN_LEVEL_CHILD_GROUPS.some((group) => {
          if (rPr && hasAnyChild(rPr, group.categories)) return false;
          return Boolean(findSourceChild(runSourcesHighToLow, group.names));
        });
        if (!needsAttrs && !needsChildren) continue;
        if (!rPr) {
          rPr = doc.createElementNS(
            run.namespaceURI ?? "",
            prefixedTagName(run, "rPr"),
          );
          run.insertBefore(rPr, run.firstChild);
          changed = true;
        }
        for (const attr of RUN_LEVEL_ATTRS) {
          if (xmlAttr(rPr, attr) !== undefined) continue;
          for (const source of runSourcesHighToLow) {
            const value = xmlAttr(source, attr);
            if (value === undefined) continue;
            rPr.setAttribute(attr, value);
            changed = true;
            break;
          }
        }
        for (const group of RUN_LEVEL_CHILD_GROUPS) {
          if (hasAnyChild(rPr, group.categories)) continue;
          const source = findSourceChild(runSourcesHighToLow, group.names);
          if (!source) continue;
          rPr.appendChild(cloneSourceIntoDoc(doc, source));
          changed = true;
        }
      }
    }
  }
  return changed;
}

/** pptx-viewer 原生支持（Or 函数映射）的自动编号类型 */
const NATIVE_AUTO_NUMBER_TYPES = new Set([
  "alphaLcParenBoth",
  "alphaLcParenR",
  "alphaLcPeriod",
  "alphaUcParenBoth",
  "alphaUcParenR",
  "alphaUcPeriod",
  "arabicParenBoth",
  "arabicParenR",
  "arabicPeriod",
  "arabic",
  "arabicPlain",
  "romanLcParenBoth",
  "romanLcParenR",
  "romanLcPeriod",
  "romanUcParenBoth",
  "romanUcParenR",
  "romanUcPeriod",
]);

function circledNumberText(value: number): string | null {
  if (value >= 1 && value <= 20) {
    return String.fromCodePoint(0x2460 + value - 1);
  }
  if (value >= 21 && value <= 35) {
    return String.fromCodePoint(0x3251 + value - 21);
  }
  if (value >= 36 && value <= 50) {
    return String.fromCodePoint(0x32b1 + value - 36);
  }
  return null;
}

/**
 * pptx-viewer 不支持 `a:buAutoNum` 的圈码等类型（circleNumDbPlain 等）：
 * 会退化为 "1." 放进按 indent 计算的极窄项目符号槽里，既丢编号又挤乱行高。
 * 这里把这类自动编号直接具体化为段落首个 run 文本（①②③…），并移除自动编号。
 */
export function materializeAutoNumberBullets(doc: Document): boolean {
  let changed = false;
  for (const txBody of Array.from(
    doc.getElementsByTagNameNS("*", "txBody"),
  )) {
    const counters = new Map<number, { type: string; next: number }>();
    for (const paragraph of Array.from(txBody.children)) {
      if (paragraph.localName !== "p") continue;
      const pPr = xmlLocalChild(paragraph, "pPr");
      if (!pPr) continue;
      const levelRaw = Number(xmlAttr(pPr, "lvl") ?? "0");
      const level = Number.isFinite(levelRaw) && levelRaw >= 0 ? levelRaw : 0;
      const buAutoNum = xmlLocalChild(pPr, "buAutoNum");
      if (!buAutoNum) {
        for (const key of Array.from(counters.keys())) {
          if (key >= level) counters.delete(key);
        }
        continue;
      }
      const type = xmlAttr(buAutoNum, "type") ?? "arabicPeriod";
      if (NATIVE_AUTO_NUMBER_TYPES.has(type)) {
        counters.delete(level);
        continue;
      }
      if (!/^circleNum/i.test(type)) continue;
      let counter = counters.get(level);
      if (!counter || counter.type !== type) {
        const startAt = Number(xmlAttr(buAutoNum, "startAt") ?? "1");
        counter = {
          type,
          next: Number.isFinite(startAt) && startAt > 0 ? startAt : 1,
        };
        counters.set(level, counter);
      }
      const value = counter.next++;
      const prefix = circledNumberText(value);
      if (!prefix) continue;
      const firstRun = Array.from(paragraph.children).find(
        (child) => child.localName === "r" || child.localName === "fld",
      );
      const rPrSource =
        (firstRun ? xmlLocalChild(firstRun, "rPr") : undefined) ??
        xmlLocalChild(paragraph, "endParaRPr");
      const run = doc.createElementNS(
        paragraph.namespaceURI ?? "",
        prefixedTagName(paragraph, "r"),
      );
      if (rPrSource) run.appendChild(cloneSourceIntoDoc(doc, rPrSource));
      const text = doc.createElementNS(
        paragraph.namespaceURI ?? "",
        prefixedTagName(paragraph, "t"),
      );
      text.textContent = prefix;
      run.appendChild(text);
      const anchor =
        firstRun ?? xmlLocalChild(paragraph, "endParaRPr") ?? null;
      paragraph.insertBefore(run, anchor);
      const buNone = doc.createElementNS(
        pPr.namespaceURI ?? "",
        prefixedTagName(pPr, "buNone"),
      );
      const buFont = xmlLocalChild(pPr, "buFont");
      pPr.replaceChild(buNone, buAutoNum);
      if (buFont) pPr.removeChild(buFont);
      // 编号已并入正文，去掉悬挂缩进避免 pptx-viewer 计算额外缩进
      if (xmlAttr(pPr, "indent") !== undefined) pPr.removeAttribute("indent");
      if (xmlAttr(pPr, "marL") !== undefined) pPr.removeAttribute("marL");
      changed = true;
    }
  }
  return changed;
}


const PRESET_DASH_FALLBACKS: Record<string, string> = {
  sysDash: "dash",
  sysDot: "dot",
  lgDash: "dash",
  lgDashDot: "dashDot",
  lgDashDotDot: "dashDot",
  sysDashDot: "dashDot",
  sysDashDotDot: "dashDot",
};

export function normalizePresetDashes(doc: Document): boolean {
  let changed = false;
  for (const element of Array.from(
    doc.getElementsByTagNameNS("*", "prstDash"),
  )) {
    const val = xmlAttr(element, "val");
    if (!val) continue;
    const mapped = PRESET_DASH_FALLBACKS[val];
    if (!mapped) continue;
    element.setAttribute("val", mapped);
    changed = true;
  }
  return changed;
}

export const TEXT_BODY_PATTERN = /<(?:[\w-]+:)?txBody\b/;
/** DrawingML 未指定字号时的默认值（18pt），与 PowerPoint 母版 otherStyle 一致 */
export const DEFAULT_RUN_FONT_SIZE = "1800";
/**
 * Wingdings 项目符号字符 → Unicode：浏览器按 Unicode 码位渲染，
 * 不认识 PowerPoint 把 ASCII 字节塞进符号字体的写法（会回退成普通字母/Ø）。
 */
const WINGDINGS_BULLET_GLYPHS: Record<string, string> = {
  l: "●",
  n: "■",
  o: "□",
  p: "❑",
  q: "❒",
  "Ø": "➢",
  "ü": "✓",
  "§": "▪",
};

export function normalizeWingdingsBullets(doc: Document): boolean {
  let changed = false;
  for (const buFont of Array.from(doc.getElementsByTagNameNS("*", "buFont"))) {
    const typeface = xmlAttr(buFont, "typeface") ?? "";
    if (!/^wingdings$/i.test(typeface.trim())) continue;
    const pPr = buFont.parentElement;
    if (!pPr) continue;
    const buChar = xmlLocalChild(pPr, "buChar");
    if (!buChar) continue;
    const char = xmlAttr(buChar, "char");
    if (char === undefined) continue;
    const mapped = WINGDINGS_BULLET_GLYPHS[char];
    if (!mapped) continue;
    buChar.setAttribute("char", mapped);
    // 浏览器按 Unicode 渲染，保留 Wingdings 字体会把符号回退成普通字母；换成符号字体
    buFont.setAttribute("typeface", "Segoe UI Symbol");
    changed = true;
  }
  return changed;
}

/**
 * PowerPoint 不为空段落渲染项目符号（符号只是编辑态标记）；
 * pptx-viewer 仍会按 buChar/buAutoNum 输出符号 span，空文本框里会凭空多出圆点/方块。
 */
export function dropEmptyParagraphBullets(doc: Document): boolean {
  let changed = false;
  for (const txBody of Array.from(doc.getElementsByTagNameNS("*", "txBody"))) {
    for (const paragraph of Array.from(txBody.children)) {
      if (paragraph.localName !== "p") continue;
      const text = Array.from(paragraph.getElementsByTagNameNS("*", "t"))
        .map((node) => node.textContent ?? "")
        .join("")
        .trim();
      if (text.length > 0) continue;
      const pPr = xmlLocalChild(paragraph, "pPr");
      if (!pPr) continue;
      const bullet = Array.from(pPr.children).find(
        (child) =>
          child.localName === "buChar" || child.localName === "buAutoNum",
      );
      if (!bullet) continue;
      const buNone = doc.createElementNS(
        bullet.namespaceURI ?? "",
        prefixedTagName(bullet, "buNone"),
      );
      pPr.replaceChild(buNone, bullet);
      changed = true;
    }
  }
  return changed;
}

export const TEXT_FILL_COLOR_NODES = new Set([
  "srgbClr",
  "schemeClr",
  "sysClr",
  "prstClr",
  "scrgbClr",
  "hslClr",
]);
const SHAPE_PAINT_TAGS = new Set([
  "noFill",
  "solidFill",
  "gradFill",
  "pattFill",
  "blipFill",
  "grpFill",
]);

function prefixedTagName(element: Element, localName: string): string {
  return element.nodeName.includes(":")
    ? `${element.nodeName.split(":")[0]}:${localName}`
    : localName;
}

function firstPaintColor(container: Element): Element | undefined {
  return Array.from(container.children).find((child) =>
    TEXT_FILL_COLOR_NODES.has(child.localName),
  );
}

/** 取渐变中最不透明的色标（同透明度取位置最接近中点者）作为纯色近似 */
function representativeGradientStop(gradFill: Element): Element | undefined {
  const gsLst = xmlLocalChild(gradFill, "gsLst");
  if (!gsLst) return undefined;
  let best: Element | undefined;
  let bestScore = -Infinity;
  for (const stop of Array.from(gsLst.children)) {
    if (stop.localName !== "gs") continue;
    const color = firstPaintColor(stop);
    if (!color) continue;
    const alphaNode = xmlLocalChild(color, "alpha");
    const alpha = alphaNode ? Number(xmlAttr(alphaNode, "val") ?? "100000") : 100000;
    const pos = Number(xmlAttr(stop, "pos") ?? "50000");
    const score = alpha - Math.abs(pos - 50000) * 0.001;
    if (score > bestScore) {
      bestScore = score;
      best = color;
    }
  }
  return best;
}

/**
 * pptx-viewer 忽略 `<p:style>`（fillRef/lnRef）与渐变描边：
 * - 连接符 `<a:ln>` 常只写宽度/箭头，颜色来自样式 lnRef ⇒ 线完全不显示；
 * - 无显式填充的形状依赖 fillRef ⇒ 丢失填充；
 * - 文本框/标题常见渐变描边 ⇒ 边框/装饰线丢失。
 * 这里把样式色与渐变描边首色烘焙为显式 solidFill。
 */
const BENT_ARROW_DEFAULTS: Record<string, number> = {
  adj1: 25000,
  adj2: 50000,
  adj3: 25000,
  adj4: 43750,
};

function readPresetAdjustments(prstGeom: Element): Record<string, number> {
  const out: Record<string, number> = {};
  const avLst = xmlLocalChild(prstGeom, "avLst");
  if (!avLst) return out;
  for (const gd of Array.from(avLst.children)) {
    if (gd.localName !== "gd") continue;
    const name = xmlAttr(gd, "name");
    const match = /^val\s+(-?\d+(?:\.\d+)?)/.exec(
      (xmlAttr(gd, "fmla") ?? "").trim(),
    );
    if (name && match) out[name] = Number(match[1]);
  }
  return out;
}

interface BentArrowGeometry {
  t: number;
  hh: number;
  hl: number;
  r: number;
}

function resolveBentArrowGeometry(
  w: number,
  h: number,
  adj: Record<string, number>,
): BentArrowGeometry | null {
  const ss = Math.min(w, h);
  if (!(ss > 0) || !(w > 0) || !(h > 0)) return null;
  const value = (key: string): number =>
    Math.min(Math.max(adj[key] ?? BENT_ARROW_DEFAULTS[key] ?? 0, 0), 100000) /
    100000;
  let t = value("adj1") * ss;
  let hh = value("adj2") * ss;
  let hl = value("adj3") * ss;
  let r = value("adj4") * ss;
  hh = Math.max(Math.min(hh, h / 2), 0);
  t = Math.min(t, Math.max(hh * 2, 0.01));
  hl = Math.max(0, Math.min(hl, w));
  const y1 = hh - t / 2;
  r = Math.max(0, Math.min(r, w - hl, h - y1));
  return { t, hh, hl, r };
}

/**
 * 生成 PowerPoint「圆角右箭头（bentArrow）」的等效路径：
 * 局部坐标（未翻转/未旋转）为头部在右、横臂向左经圆角弯折到左侧竖臂向下。
 * pptx-viewer 把 bentArrow 映射成普通右箭头且忽略 adj 调整值，粗箭头会盖住版面。
 */
function buildBentArrowCommands(
  w: number,
  h: number,
  geometry: BentArrowGeometry,
): string[] {
  const { t, hh, hl, r } = geometry;
  const y1 = hh - t / 2;
  const y2 = hh + t / 2;
  const ri = Math.max(0, r - t);
  const k = 0.5522847498;
  const x = (px: number): string =>
    String(Math.min(100000, Math.max(0, Math.round((px / w) * 100000))));
  const y = (py: number): string =>
    String(Math.min(100000, Math.max(0, Math.round((py / h) * 100000))));
  const pt = (px: number, py: number): string =>
    `<a:pt x="${x(px)}" y="${y(py)}"/>`;
  const move = (px: number, py: number): string =>
    `<a:moveTo>${pt(px, py)}</a:moveTo>`;
  const line = (px: number, py: number): string =>
    `<a:lnTo>${pt(px, py)}</a:lnTo>`;
  const curve = (
    x1: number,
    y1v: number,
    x2: number,
    y2v: number,
    x3: number,
    y3v: number,
  ): string =>
    `<a:cubicBezTo>${pt(x1, y1v)}${pt(x2, y2v)}${pt(x3, y3v)}</a:cubicBezTo>`;
  const headBase = w - hl;
  const cmds: string[] = [];
  cmds.push(move(w, hh));
  cmds.push(line(headBase, 0));
  cmds.push(line(headBase, y1));
  cmds.push(line(r, y1));
  cmds.push(curve(r - r * k, y1, 0, y1 + r - r * k, 0, y1 + r));
  cmds.push(line(0, h));
  cmds.push(line(t, h));
  cmds.push(line(t, y2 + ri));
  cmds.push(
    curve(t, y2 + ri - ri * k, t + ri - ri * k, y2, t + ri, y2),
  );
  cmds.push(line(headBase, y2));
  cmds.push(line(headBase, hh * 2));
  cmds.push("<a:close/>");
  return cmds;
}

/** 把 pptx-viewer 无法正确绘制的预设形状改写为等效 custGeom 路径 */
export function normalizePresetGeometries(doc: Document): boolean {
  let changed = false;
  for (const shape of Array.from(doc.getElementsByTagName("*"))) {
    if (shape.localName !== "sp" && shape.localName !== "cxnSp") continue;
    const spPr = xmlLocalChild(shape, "spPr");
    if (!spPr) continue;
    const prstGeom = xmlLocalChild(spPr, "prstGeom");
    if (!prstGeom) continue;
    const prst = xmlAttr(prstGeom, "prst");
    if (
      prst !== "bentArrow" &&
      prst !== "flowChartOffpageConnector" &&
      prst !== "arc"
    ) {
      continue;
    }
    const xfrm = xmlLocalChild(spPr, "xfrm");
    const ext = xfrm ? xmlLocalChild(xfrm, "ext") : undefined;
    if (!ext) continue;
    const w = Number(xmlAttr(ext, "cx"));
    const h = Number(xmlAttr(ext, "cy"));
    if (!(w > 0) || !(h > 0)) continue;
    let commands: string[] | null = null;
    if (prst === "bentArrow") {
      const geometry = resolveBentArrowGeometry(
        w,
        h,
        readPresetAdjustments(prstGeom),
      );
      if (geometry) commands = buildBentArrowCommands(w, h, geometry);
    } else if (prst === "arc") {
      // 弧形（圆弧/椭圆弧）：pptx-viewer 映射到内部 arc 但绘制分支缺失，退化为矩形；
      // 这里按起止角生成等效 custGeom 圆弧路径（adj1/adj2 为 1/60000 度）
      const adj = readPresetAdjustments(prstGeom);
      const start = Number.isFinite(adj.adj1) ? adj.adj1 : 16200000;
      const end = Number.isFinite(adj.adj2) ? adj.adj2 : 0;
      const fullTurn = 21600000;
      let sweep = (((end - start) % fullTurn) + fullTurn) % fullTurn;
      if (sweep === 0) sweep = fullTurn;
      const startRad = (start / 60000) * (Math.PI / 180);
      const startX = Math.round(50000 + 50000 * Math.cos(startRad));
      const startY = Math.round(50000 + 50000 * Math.sin(startRad));
      commands = [
        `<a:moveTo><a:pt x="${startX}" y="${startY}"/></a:moveTo>`,
        `<a:arcTo wR="50000" hR="50000" stAng="${Math.round(start)}" swAng="${Math.round(sweep)}"/>`,
      ];
    } else {
      // 文档离页连接符：矩形主体 + 下方三角尖
      commands = [
        '<a:moveTo><a:pt x="0" y="0"/></a:moveTo>',
        '<a:lnTo><a:pt x="100000" y="0"/></a:lnTo>',
        '<a:lnTo><a:pt x="100000" y="80000"/></a:lnTo>',
        '<a:lnTo><a:pt x="50000" y="100000"/></a:lnTo>',
        '<a:lnTo><a:pt x="0" y="80000"/></a:lnTo>',
        "<a:close/>",
      ];
    }
    if (!commands) continue;
    const markup =
      `<a:custGeom xmlns:a="${prstGeom.namespaceURI ?? ""}">` +
      "<a:avLst/><a:gdLst/><a:ahLst/><a:cxnLst/><a:rect l=\"0\" t=\"0\" r=\"r\" b=\"b\"/>" +
      "<a:pathLst>" +
      `<a:path w="100000" h="100000">${commands.join("")}</a:path>` +
      "</a:pathLst></a:custGeom>";
    const parsed = new DOMParser().parseFromString(markup, "application/xml")
      .documentElement;
    if (parsed.localName !== "custGeom") continue;
    const imported = doc.importNode(parsed, true);
    spPr.replaceChild(imported, prstGeom);
    changed = true;
  }
  return changed;
}

export function resolvePresetStylePaint(doc: Document): boolean {
  let changed = false;
  for (const shape of Array.from(doc.getElementsByTagName("*"))) {
    if (shape.localName !== "sp" && shape.localName !== "cxnSp") continue;
    const spPr = xmlLocalChild(shape, "spPr");
    if (!spPr) continue;
    const style = xmlLocalChild(shape, "style");
    const ln = xmlLocalChild(spPr, "ln");
    if (ln) {
      const gradFill = xmlLocalChild(ln, "gradFill");
      if (gradFill) {
        const color = representativeGradientStop(gradFill);
        if (color) {
          const solid = doc.createElementNS(
            gradFill.namespaceURI ?? "",
            prefixedTagName(gradFill, "solidFill"),
          );
          solid.appendChild(color.cloneNode(true));
          ln.replaceChild(solid, gradFill);
          changed = true;
        }
      }
      const hasLinePaint = Array.from(ln.children).some((child) =>
        SHAPE_PAINT_TAGS.has(child.localName),
      );
      if (style && !hasLinePaint) {
        const lnRef = xmlLocalChild(style, "lnRef");
        const refIdx = lnRef ? Number(xmlAttr(lnRef, "idx") ?? "0") : 0;
        const refColor = lnRef ? firstPaintColor(lnRef) : undefined;
        if (refIdx > 0 && refColor) {
          const solid = doc.createElementNS(
            ln.namespaceURI ?? "",
            prefixedTagName(ln, "solidFill"),
          );
          solid.appendChild(refColor.cloneNode(true));
          ln.insertBefore(solid, ln.firstChild);
          changed = true;
        }
      }
    }
    if (style) {
      const useBgFillRaw = xmlAttr(shape, "useBgFill");
      const useBgFill = useBgFillRaw === "1" || useBgFillRaw === "true";
      const hasShapePaint = Array.from(spPr.children).some((child) =>
        SHAPE_PAINT_TAGS.has(child.localName),
      );
      // useBgFill 的形状取幻灯片背景填充，不能套用 fillRef（否则会变成主题色色块）
      if (!useBgFill && !hasShapePaint) {
        const fillRef = xmlLocalChild(style, "fillRef");
        const fillIdx = fillRef ? Number(xmlAttr(fillRef, "idx") ?? "0") : 0;
        const fillColor = fillRef ? firstPaintColor(fillRef) : undefined;
        if (fillIdx > 0 && fillColor) {
          const solid = doc.createElementNS(
            spPr.namespaceURI ?? "",
            prefixedTagName(spPr, "solidFill"),
          );
          solid.appendChild(fillColor.cloneNode(true));
          if (ln) spPr.insertBefore(solid, ln);
          else spPr.appendChild(solid);
          changed = true;
        }
      }
      // fontRef 是形状文本的默认颜色（如白字蓝底横幅）；pptx-viewer 忽略 style，
      // 未显式指定颜色的 run 会退化为默认黑字，这里补成 fontRef 颜色。
      const fontRef = xmlLocalChild(style, "fontRef");
      const fontColor = fontRef ? firstPaintColor(fontRef) : undefined;
      const txBody = xmlLocalChild(shape, "txBody");
      if (fontColor && txBody) {
        for (const paragraph of Array.from(txBody.children)) {
          if (paragraph.localName !== "p") continue;
          for (const run of Array.from(paragraph.children)) {
            if (run.localName !== "r" && run.localName !== "fld") continue;
            let rPr = xmlLocalChild(run, "rPr");
            if (
              rPr &&
              Array.from(rPr.children).some((child) =>
                RUN_FILL_CATEGORIES.includes(child.localName),
              )
            ) {
              continue;
            }
            if (!rPr) {
              rPr = doc.createElementNS(
                run.namespaceURI ?? "",
                prefixedTagName(run, "rPr"),
              );
              run.insertBefore(rPr, run.firstChild);
            }
            const solid = doc.createElementNS(
              rPr.namespaceURI ?? "",
              prefixedTagName(rPr, "solidFill"),
            );
            solid.appendChild(fontColor.cloneNode(true));
            rPr.appendChild(solid);
            changed = true;
          }
        }
      }
    }
  }
  return changed;
}

/**
 * pptx-viewer 读取文本时对每个 `<a:t>` 做 trim：像 "2. "（标题序号后的空格）
 * 会丢空格显示成 "2.预期成效"。用私有区占位符保护首尾空格（trim 不会去掉），
 * 在 SVG 后处理阶段再还原为普通空格。
 */
