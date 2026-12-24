/**
 * PPTX 预览前规范化（客户端预览专用，不写回磁盘）。
 *
 * 解决两类兼容问题：
 * 1. 部分生成器写出的关系 Target 为绝对路径（`/ppt/slides/...`），
 *    pptx-viewer 会再拼 `ppt/` 前缀导致找不到幻灯片；
 * 2. Office 公式（OMML）在 PPTX 中包裹于 `mc:AlternateContent`，
 *    pptx-viewer 不展开 `mc:Fallback` 文本节点，预览时公式会空白。
 *    预览前把 AlternateContent 替换为其 Fallback 内容（可读公式文本）。
 */
import { strFromU8, strToU8, unzipSync, zipSync } from "fflate";

function toRelativePackageTarget(
  relsName: string,
  absoluteTarget: string,
): string {
  const withoutLeading = absoluteTarget.replace(/^\/+/, "");
  const relsIndex = relsName.lastIndexOf("_rels/");
  const baseDir =
    relsIndex > 0 ? relsName.slice(0, relsIndex).replace(/\/$/, "") : "";
  if (!baseDir) return withoutLeading;
  const fromParts = baseDir.split("/").filter(Boolean);
  const toParts = withoutLeading.split("/").filter(Boolean);
  let common = 0;
  while (
    common < fromParts.length &&
    common < toParts.length &&
    fromParts[common] === toParts[common]
  ) {
    common++;
  }
  const ups = Array.from({ length: fromParts.length - common }, () => "..");
  return [...ups, ...toParts.slice(common)].join("/");
}

/**
 * pptx-viewer 的 getByType 回退匹配用子串包含（`"relationships/slideMaster".includes("slide")`），
 * 若 presentation.xml.rels 中 slide 关系先于 slideMaster 出现，会把幻灯片当成母版解析，
 * 导致缺少母版/版式的幻灯片回退到错误“母版”（典型表现：其他页内容叠在本页上）。
 * 预览前把 slideMaster 关系排到最前即可恢复正确解析。
 */
function reorderPresentationRelationships(xml: string): string {
  const tagRe = /<Relationship\b[^>]*>/g;
  const tags = xml.match(tagRe);
  if (!tags || tags.length < 2) return xml;
  const isMaster = (tag: string) =>
    /Type="[^"]*\/slideMaster"/.test(tag);
  const isSlide = (tag: string) => /Type="[^"]*\/slide"/.test(tag);
  const firstMaster = tags.findIndex(isMaster);
  const firstSlide = tags.findIndex(isSlide);
  if (firstMaster === -1 || firstSlide === -1 || firstMaster < firstSlide) {
    return xml;
  }
  const reordered = [
    ...tags.filter(isMaster),
    ...tags.filter((tag) => !isMaster(tag)),
  ];
  let cursor = 0;
  return xml.replace(tagRe, () => reordered[cursor++]!);
}

function unwrapAlternateContent(xml: string): string {
  return xml.replace(
    /<mc:AlternateContent\b[^>]*>[\s\S]*?<\/mc:AlternateContent>/g,
    (block) => block.match(/<mc:Fallback>([\s\S]*?)<\/mc:Fallback>/)?.[1] ?? "",
  );
}

/** XML 仿射变换矩阵：x' = a*x + c*y + e；y' = b*x + d*y + f */
interface Affine {
  a: number;
  b: number;
  c: number;
  d: number;
  e: number;
  f: number;
}

const IDENTITY_AFFINE: Affine = { a: 1, b: 0, c: 0, d: 1, e: 0, f: 0 };

function multiplyAffine(outer: Affine, inner: Affine): Affine {
  return {
    a: outer.a * inner.a + outer.c * inner.b,
    b: outer.b * inner.a + outer.d * inner.b,
    c: outer.a * inner.c + outer.c * inner.d,
    d: outer.b * inner.c + outer.d * inner.d,
    e: outer.a * inner.e + outer.c * inner.f + outer.e,
    f: outer.b * inner.e + outer.d * inner.f + outer.f,
  };
}

function xmlLocalChild(parent: Element, localName: string): Element | undefined {
  return Array.from(parent.children).find(
    (child) => child.localName === localName,
  );
}

function xmlAttr(el: Element, name: string): string | undefined {
  for (const attr of Array.from(el.attributes)) {
    if (attr.localName === name || attr.name === name) return attr.value;
  }
  return undefined;
}

function xmlNumber(el: Element | undefined, name: string, fallback = 0): number {
  if (!el) return fallback;
  const value = Number(xmlAttr(el, name));
  return Number.isFinite(value) ? value : fallback;
}

function xmlBoolAttr(el: Element, name: string): boolean {
  const value = xmlAttr(el, name);
  return value === "1" || value === "true";
}

function groupAffine(group: Element): Affine {
  const grpSpPr = xmlLocalChild(group, "grpSpPr");
  const xfrm = grpSpPr ? xmlLocalChild(grpSpPr, "xfrm") : undefined;
  if (!xfrm) return IDENTITY_AFFINE;
  const off = xmlLocalChild(xfrm, "off");
  const ext = xmlLocalChild(xfrm, "ext");
  if (!off || !ext) return IDENTITY_AFFINE;
  const offX = xmlNumber(off, "x");
  const offY = xmlNumber(off, "y");
  const extX = xmlNumber(ext, "cx");
  const extY = xmlNumber(ext, "cy");
  const chOff = xmlLocalChild(xfrm, "chOff");
  const chExt = xmlLocalChild(xfrm, "chExt");
  // 未声明子坐标系时按恒等映射处理（子元素坐标沿用父坐标系）
  const chOffX = chOff ? xmlNumber(chOff, "x") : offX;
  const chOffY = chOff ? xmlNumber(chOff, "y") : offY;
  const chExtX = chExt ? xmlNumber(chExt, "cx") : extX;
  const chExtY = chExt ? xmlNumber(chExt, "cy") : extY;
  const scaleX = chExtX !== 0 ? extX / chExtX : 1;
  const scaleY = chExtY !== 0 ? extY / chExtY : 1;
  let matrix: Affine = {
    a: scaleX,
    b: 0,
    c: 0,
    d: scaleY,
    e: offX - chOffX * scaleX,
    f: offY - chOffY * scaleY,
  };
  const centerX = offX + extX / 2;
  const centerY = offY + extY / 2;
  const flipH = xmlBoolAttr(xfrm, "flipH");
  const flipV = xmlBoolAttr(xfrm, "flipV");
  if (flipH || flipV) {
    const fx = flipH ? -1 : 1;
    const fy = flipV ? -1 : 1;
    matrix = multiplyAffine(
      {
        a: fx,
        b: 0,
        c: 0,
        d: fy,
        e: centerX - fx * centerX,
        f: centerY - fy * centerY,
      },
      matrix,
    );
  }
  const rot = xmlNumber(xfrm, "rot", 0) / 60000;
  if (rot !== 0) {
    const rad = (rot * Math.PI) / 180;
    const cos = Math.cos(rad);
    const sin = Math.sin(rad);
    matrix = multiplyAffine(
      {
        a: cos,
        b: sin,
        c: -sin,
        d: cos,
        e: centerX - cos * centerX + sin * centerY,
        f: centerY - sin * centerX - cos * centerY,
      },
      matrix,
    );
  }
  return matrix;
}

function leafXfrm(el: Element): Element | undefined {
  if (el.localName === "graphicFrame") return xmlLocalChild(el, "xfrm");
  const spPr = xmlLocalChild(el, "spPr");
  return spPr ? xmlLocalChild(spPr, "xfrm") : undefined;
}

function setXmlAttr(el: Element, name: string, value: string): void {
  el.setAttribute(name, value);
}

/**
 * 将分组变换烘焙进叶子元素坐标。
 *
 * pptx-viewer 解析 `p:grpSp` 时只取其 off/ext 平移，忽略 chOff/chExt 子坐标系缩放，
 * 导致真实 PPTX 中分组内图形被缩成 0.1~1px 几乎不可见；这里在预览副本中把分组展开，
 * 把嵌套的 off/ext/chOff/chExt（以及旋转/翻转）变换合成后写入每个叶子 xfrm。
 */
function applyAffineToLeaf(leaf: Element, transform: Affine): void {
  const xfrm = leafXfrm(leaf);
  if (!xfrm) return;
  const off = xmlLocalChild(xfrm, "off");
  const ext = xmlLocalChild(xfrm, "ext");
  if (!off || !ext) return;
  const x = xmlNumber(off, "x");
  const y = xmlNumber(off, "y");
  const width = xmlNumber(ext, "cx");
  const height = xmlNumber(ext, "cy");
  const centerX = transform.a * (x + width / 2) + transform.c * (y + height / 2) + transform.e;
  const centerY = transform.b * (x + width / 2) + transform.d * (y + height / 2) + transform.f;
  const leafRot = xmlNumber(xfrm, "rot", 0);
  let newRot = leafRot;
  let flipH = xmlBoolAttr(xfrm, "flipH");
  let flipV = xmlBoolAttr(xfrm, "flipV");
  const axisAligned =
    Math.abs(transform.b) < 1e-6 && Math.abs(transform.c) < 1e-6;
  let newWidth: number;
  let newHeight: number;
  if (axisAligned) {
    const scaleX = transform.a;
    const scaleY = transform.d;
    newWidth = Math.abs(width * scaleX);
    newHeight = Math.abs(height * scaleY);
    if (scaleX < 0) flipH = !flipH;
    if (scaleY < 0) flipV = !flipV;
    // 单轴镜像会把旋转方向也镜像（双轴镜像等价于 180° 旋转，不改 rot）
    if ((scaleX < 0) !== (scaleY < 0) && leafRot !== 0) {
      newRot = -leafRot;
    }
  } else {
    const scaleX = Math.hypot(transform.a, transform.b);
    const scaleY = Math.hypot(transform.c, transform.d);
    newWidth = Math.abs(width * scaleX);
    newHeight = Math.abs(height * scaleY);
    const angleDeg = (Math.atan2(transform.b, transform.a) * 180) / Math.PI;
    newRot = leafRot + Math.round(angleDeg * 60000);
    const det =
      transform.a * transform.d - transform.b * transform.c;
    if (det < 0) flipH = !flipH;
  }
  setXmlAttr(off, "x", String(Math.round(centerX - newWidth / 2)));
  setXmlAttr(off, "y", String(Math.round(centerY - newHeight / 2)));
  setXmlAttr(ext, "cx", String(Math.round(newWidth)));
  setXmlAttr(ext, "cy", String(Math.round(newHeight)));
  if (newRot !== 0) setXmlAttr(xfrm, "rot", String(Math.round(newRot)));
  else if (xmlAttr(xfrm, "rot") !== undefined) setXmlAttr(xfrm, "rot", "0");
  if (flipH) setXmlAttr(xfrm, "flipH", "1");
  else if (xmlAttr(xfrm, "flipH") !== undefined) xfrm.removeAttribute("flipH");
  if (flipV) setXmlAttr(xfrm, "flipV", "1");
  else if (xmlAttr(xfrm, "flipV") !== undefined) xfrm.removeAttribute("flipV");
}

function collectFlattenedGroupLeaves(
  group: Element,
  parentTransform: Affine,
  out: Element[],
): void {
  const transform = multiplyAffine(parentTransform, groupAffine(group));
  for (const child of Array.from(group.children)) {
    const local = child.localName;
    if (local === "grpSp") {
      collectFlattenedGroupLeaves(child, transform, out);
    } else if (
      local === "sp" ||
      local === "pic" ||
      local === "cxnSp" ||
      local === "graphicFrame"
    ) {
      const clone = child.cloneNode(true) as Element;
      applyAffineToLeaf(clone, transform);
      out.push(clone);
    }
  }
}

function flattenGroupShapes(spTree: Element): boolean {
  let changed = false;
  const flattened: Element[] = [];
  for (const child of Array.from(spTree.children)) {
    if (child.localName === "grpSp") {
      const leaves: Element[] = [];
      collectFlattenedGroupLeaves(child, IDENTITY_AFFINE, leaves);
      flattened.push(...leaves);
      changed = true;
    } else {
      flattened.push(child);
    }
  }
  if (!changed) return false;
  while (spTree.firstChild) spTree.removeChild(spTree.firstChild);
  for (const child of flattened) spTree.appendChild(child);
  return true;
}

const VERTICAL_BODY_PATTERN =
  /<(?:[\w-]+:)?bodyPr\b[^>]*\bvert="(?:vert|eaVert|vert270|mongolianVert|wordArtVert|wordArtVertRtl)"/;
const SUPPORTED_TEXT_WARP_PRESETS = new Set([
  "textArchUp",
  "textArchDown",
  "textArchUpPour",
  "textArchDownPour",
  "textCurveUp",
  "textCurveDown",
  "textCurveUpPour",
  "textCurveDownPour",
  "textWave1",
  "textWave2",
  "textWave4",
  "textDoubleWave1",
]);
const TEXT_WARP_PATTERN =
  /<(?:[\w-]+:)?prstTxWarp\b[^>]*\bprst="(?:textArch(?:Up|Down)(?:Pour)?|textCurve(?:Up|Down)(?:Pour)?|textWave(?:1|2|4)|textDoubleWave1)"/;

/** 弧形/波浪文字零宽标记：经 pptx-viewer 传到 SVG 后由文本适配层还原为逐字路径排布 */
export const PPTX_TEXT_WARP_MARKERS = {
  archUp: "\u200B\u200C\u200D\u200B",
  archDown: "\u200D\u200C\u200B\u200D",
  wave1: "\u200C\u200B\u2060\u200D",
  wave2: "\u2060\u200D\u200C\u200B",
  wave4: "\u200B\u2060\u200D\u200C",
} as const;
const NORM_AUTOFIT_REDUCTION_PATTERN =
  /<(?:[\w-]+:)?normAutofit\b[^>]*\blnSpcReduction="[1-9]\d*"/;

/**
 * normAutofit 的 lnSpcReduction 需要作用于默认行距（无显式 lnSpc 的段落）；
 * pptx-viewer 只在段落已有 lineSpacing 时才乘以 (1-reduction)，这里为缺少 lnSpc
 * 的段落补 100% 行距占位，使其同样被缩减。
 */
function normalizeNormAutofitLineSpacing(doc: Document): boolean {
  let changed = false;
  for (const bodyPr of Array.from(doc.getElementsByTagNameNS("*", "bodyPr"))) {
    const normAutofit = Array.from(bodyPr.children).find(
      (child) => child.localName === "normAutofit",
    );
    if (!normAutofit) continue;
    const reduction = Number(
      Array.from(normAutofit.attributes).find(
        (attr) => attr.localName === "lnSpcReduction",
      )?.value ?? 0,
    );
    if (!Number.isFinite(reduction) || reduction <= 0) continue;
    const txBody = bodyPr.parentElement;
    if (!txBody || txBody.localName !== "txBody") continue;
    const namespace = txBody.namespaceURI;
    const create = (name: string): Element =>
      namespace ? doc.createElementNS(namespace, name) : doc.createElement(name);
    for (const paragraph of Array.from(txBody.children)) {
      if (paragraph.localName !== "p") continue;
      let pPr = xmlLocalChild(paragraph, "pPr");
      if (pPr && xmlLocalChild(pPr, "lnSpc")) continue;
      if (!pPr) {
        pPr = create("a:pPr");
        paragraph.insertBefore(pPr, paragraph.firstChild);
      }
      const lnSpc = create("a:lnSpc");
      const spcPct = create("a:spcPct");
      spcPct.setAttribute("val", "100000");
      lnSpc.appendChild(spcPct);
      pPr.insertBefore(lnSpc, pPr.firstChild);
      changed = true;
    }
  }
  return changed;
}

/**
 * pptx-viewer 忽略 bodyPr/@vert（竖排文本），把竖排文本按逐字换行处理，
 * 使中文竖排按字自上而下堆叠（CSS pre-wrap 渲染换行）。
 */
function normalizeVerticalTextBodies(doc: Document): boolean {
  let changed = false;
  for (const bodyPr of Array.from(doc.getElementsByTagNameNS("*", "bodyPr"))) {
    const vert = Array.from(bodyPr.attributes).find(
      (attr) => attr.localName === "vert",
    )?.value;
    if (!vert || vert === "horz") continue;
    const txBody = bodyPr.parentElement;
    if (!txBody || txBody.localName !== "txBody") continue;
    let isFirstChar = true;
    for (const textEl of Array.from(txBody.getElementsByTagNameNS("*", "t"))) {
      const text = textEl.textContent ?? "";
      if (!text) continue;
      const chars = Array.from(text);
      textEl.textContent = chars
        .map((ch, index) =>
          isFirstChar && index === 0 ? ch : `\n${ch}`,
        )
        .join("");
      isFirstChar = false;
      changed = true;
    }
  }
  return changed;
}

/** 为 textArchUp/textArchDown 文本首段注入零宽标记，供预览层做弧形排布近似 */
function normalizeTextWarpMarkers(doc: Document): boolean {
  let changed = false;
  for (const sp of Array.from(doc.getElementsByTagNameNS("*", "sp"))) {
    const bodyPr = sp.getElementsByTagNameNS("*", "bodyPr")[0];
    if (!bodyPr) continue;
    const warp = Array.from(bodyPr.children).find(
      (child) => child.localName === "prstTxWarp",
    );
    if (!warp) continue;
    const prst = Array.from(warp.attributes).find(
      (attr) => attr.localName === "prst",
    )?.value;
    if (!prst || !SUPPORTED_TEXT_WARP_PRESETS.has(prst)) continue;
    const textEl = sp.getElementsByTagNameNS("*", "t")[0];
    if (!textEl) continue;
    let marker: string;
    if (/Wave/.test(prst)) {
      marker =
        prst === "textWave2"
          ? PPTX_TEXT_WARP_MARKERS.wave2
          : prst === "textWave4"
            ? PPTX_TEXT_WARP_MARKERS.wave4
            : PPTX_TEXT_WARP_MARKERS.wave1;
    } else {
      marker = /Down/.test(prst)
        ? PPTX_TEXT_WARP_MARKERS.archDown
        : PPTX_TEXT_WARP_MARKERS.archUp;
    }
    textEl.textContent = `${marker}${textEl.textContent ?? ""}`;
    changed = true;
  }
  return changed;
}

const SUPPORTED_PPTX_CHART_TAGS = [
  "barChart",
  "bar3DChart",
  "pieChart",
  "pie3DChart",
  "doughnutChart",
  "lineChart",
  "line3DChart",
  "areaChart",
  "area3DChart",
  "scatterChart",
];

interface SlideNormalizeContext {
  resolveTarget: (rid: string) => string | undefined;
  getFileText: (path: string) => string | undefined;
}

function runText(chunk: string): string {
  return chunk
    .replace(/&lt;/g, "<")
    .replace(/&gt;/g, ">")
    .replace(/&quot;/g, '"')
    .replace(/&apos;/g, "'")
    .replace(/&amp;/g, "&");
}

function relsPathForPart(partPath: string): string {
  const slash = partPath.lastIndexOf("/");
  const dir = slash >= 0 ? partPath.slice(0, slash) : "";
  const file = slash >= 0 ? partPath.slice(slash + 1) : partPath;
  return `${dir}/_rels/${file}.rels`;
}

function resolvePartTarget(partPath: string, target: string): string {
  if (target.startsWith("/")) return target.replace(/^\/+/, "");
  const slash = partPath.lastIndexOf("/");
  const baseDir = slash >= 0 ? partPath.slice(0, slash) : "";
  const parts = baseDir.split("/").filter(Boolean);
  for (const segment of target.split("/")) {
    if (!segment || segment === ".") continue;
    if (segment === "..") parts.pop();
    else parts.push(segment);
  }
  return parts.join("/");
}

function parsePartRelationships(
  xml: string | undefined,
  partPath: string,
): Map<string, string> {
  const map = new Map<string, string>();
  if (!xml) return map;
  for (const match of xml.matchAll(/<Relationship\b[^>]*>/g)) {
    const tag = match[0];
    const id = /\bId="([^"]*)"/.exec(tag)?.[1];
    const target = /\bTarget="([^"]*)"/.exec(tag)?.[1];
    if (id && target) map.set(id, resolvePartTarget(partPath, target));
  }
  return map;
}

function chartPlotArea(chartXml: string): string | undefined {
  return /<(?:[\w-]+:)?plotArea\b[^>]*>([\s\S]*?)<\/(?:[\w-]+:)?plotArea>/.exec(
    chartXml,
  )?.[1];
}

function isSupportedPptxChart(chartXml: string): boolean {
  const plotArea = chartPlotArea(chartXml);
  if (!plotArea) return false;
  return SUPPORTED_PPTX_CHART_TAGS.some((tag) =>
    new RegExp(`<(?:[\\w-]+:)?${tag}\\b`).test(plotArea),
  );
}

function extractChartTitle(xml: string): string | undefined {
  const chartBody =
    /<(?:[\w-]+:)?chart\b[^>]*>([\s\S]*?)<\/(?:[\w-]+:)?chart>/.exec(xml)?.[1] ??
    xml;
  const plotIndex = chartBody.search(/<(?:[\w-]+:)?plotArea\b/);
  const head = plotIndex >= 0 ? chartBody.slice(0, plotIndex) : chartBody;
  const titleBlock =
    /<(?:[\w-]+:)?title\b[^>]*>([\s\S]*?)<\/(?:[\w-]+:)?title>/.exec(head)?.[1];
  if (!titleBlock) return undefined;
  const texts = Array.from(
    titleBlock.matchAll(
      /<(?:[\w-]+:)?t\b[^>]*>([\s\S]*?)<\/(?:[\w-]+:)?t>/g,
    ),
  ).map((match) => runText(match[1] ?? ""));
  const title = texts.join("").trim();
  return title || undefined;
}

function extractChartSeriesSummary(xml: string): string[] {
  const lines: string[] = [];
  const serRe =
    /<(?:[\w-]+:)?ser\b[^>]*>([\s\S]*?)<\/(?:[\w-]+:)?ser>/g;
  let serMatch: RegExpExecArray | null;
  while ((serMatch = serRe.exec(xml)) !== null && lines.length < 4) {
    const body = serMatch[1] ?? "";
    let name = "";
    const txBlock =
      /<(?:[\w-]+:)?tx\b[^>]*>([\s\S]*?)<\/(?:[\w-]+:)?tx>/.exec(body)?.[1];
    if (txBlock) {
      const literal = /<(?:[\w-]+:)?v\b[^>]*>([\s\S]*?)<\/(?:[\w-]+:)?v>/.exec(
        txBlock,
      )?.[1];
      if (literal !== undefined) {
        name = runText(literal).trim();
      } else {
        name = Array.from(
          txBlock.matchAll(
            /<(?:[\w-]+:)?t\b[^>]*>([\s\S]*?)<\/(?:[\w-]+:)?t>/g,
          ),
        )
          .map((match) => runText(match[1] ?? ""))
          .join("")
          .trim();
      }
    }
    const valuesBlock =
      /<(?:[\w-]+:)?(?:val|yVal)\b[^>]*>([\s\S]*?)<\/(?:[\w-]+:)?(?:val|yVal)>/.exec(
        body,
      )?.[1] ?? "";
    const values: string[] = [];
    for (const pt of valuesBlock.matchAll(
      /<(?:[\w-]+:)?pt\b[^>]*\bidx="\d+"[^>]*>([\s\S]*?)<\/(?:[\w-]+:)?pt>/g,
    )) {
      if (values.length >= 8) break;
      const value =
        /<(?:[\w-]+:)?v\b[^>]*>([\s\S]*?)<\/(?:[\w-]+:)?v>/.exec(
          pt[1] ?? "",
        )?.[1] ?? "";
      const text = runText(value).trim();
      if (text) values.push(text);
    }
    if (name || values.length > 0) {
      lines.push(
        `${name || "系列"}：${values.length > 0 ? values.join(" / ") : "暂无数据"}`,
      );
    }
  }
  return lines;
}

function extractDiagramTexts(xml: string): string[] {
  const texts: string[] = [];
  for (const match of xml.matchAll(
    /<(?:[A-Za-z][\w-]*:)?t\b[^>]*>([\s\S]*?)<\/(?:[A-Za-z][\w-]*:)?t>/g,
  )) {
    const text = runText(match[1] ?? "").trim();
    if (text && !texts.includes(text)) texts.push(text);
    if (texts.length >= 12) break;
  }
  return texts;
}

function createFallbackTextShape(
  doc: Document,
  frame: Element,
  texts: string[],
): Element | null {
  const presentationNs = frame.namespaceURI;
  const drawingNs =
    frame.getElementsByTagNameNS("*", "graphicData")[0]?.namespaceURI ??
    frame.getElementsByTagNameNS("*", "xfrm")[0]?.namespaceURI ??
    presentationNs;
  if (!presentationNs || !drawingNs) return null;
  const makeP = (name: string): Element =>
    doc.createElementNS(presentationNs, `p:${name}`);
  const makeA = (name: string): Element =>
    doc.createElementNS(drawingNs, `a:${name}`);
  const shape = makeP("sp");
  const nvSpPr = makeP("nvSpPr");
  const originalCnv =
    frame.getElementsByTagNameNS("*", "cNvPr")[0] ?? undefined;
  const cNvPr = makeP("cNvPr");
  cNvPr.setAttribute("id", xmlAttr(originalCnv ?? frame, "id") ?? "9001");
  cNvPr.setAttribute(
    "name",
    xmlAttr(originalCnv ?? frame, "name") ?? "Preview fallback",
  );
  const cNvSpPr = makeP("cNvSpPr");
  cNvSpPr.setAttribute("txBox", "1");
  nvSpPr.append(cNvPr, cNvSpPr, makeP("nvPr"));
  shape.appendChild(nvSpPr);

  const spPr = makeP("spPr");
  const frameXfrm =
    xmlLocalChild(frame, "xfrm") ??
    frame.getElementsByTagNameNS("*", "xfrm")[0];
  if (frameXfrm) {
    const xfrm = makeA("xfrm");
    for (const attrName of ["rot", "flipH", "flipV"]) {
      const value = xmlAttr(frameXfrm, attrName);
      if (value !== undefined) xfrm.setAttribute(attrName, value);
    }
    for (const child of Array.from(frameXfrm.children)) {
      if (child.localName === "off" || child.localName === "ext") {
        xfrm.appendChild(child.cloneNode(true));
      }
    }
    spPr.appendChild(xfrm);
  }
  const prstGeom = makeA("prstGeom");
  prstGeom.setAttribute("prst", "rect");
  prstGeom.appendChild(makeA("avLst"));
  spPr.appendChild(prstGeom);
  const fill = makeA("solidFill");
  const fillColor = makeA("srgbClr");
  fillColor.setAttribute("val", "F8FAFC");
  fill.appendChild(fillColor);
  spPr.appendChild(fill);
  const line = makeA("ln");
  line.setAttribute("w", "12700");
  const lineFill = makeA("solidFill");
  const lineColor = makeA("srgbClr");
  lineColor.setAttribute("val", "94A3B8");
  lineFill.appendChild(lineColor);
  line.appendChild(lineFill);
  const dash = makeA("prstDash");
  dash.setAttribute("val", "dash");
  line.appendChild(dash);
  spPr.appendChild(line);
  shape.appendChild(spPr);

  const txBody = makeP("txBody");
  const bodyPr = makeA("bodyPr");
  bodyPr.setAttribute("wrap", "square");
  bodyPr.setAttribute("lIns", "91440");
  bodyPr.setAttribute("rIns", "91440");
  bodyPr.setAttribute("tIns", "45720");
  bodyPr.setAttribute("bIns", "45720");
  txBody.appendChild(bodyPr);
  txBody.appendChild(makeA("lstStyle"));
  for (const [index, text] of texts.slice(0, 6).entries()) {
    const paragraph = makeA("p");
    const run = makeA("r");
    const rPr = makeA("rPr");
    rPr.setAttribute("lang", "zh-CN");
    rPr.setAttribute("sz", index === 0 ? "1400" : "1050");
    if (index === 0) rPr.setAttribute("b", "1");
    const textFill = makeA("solidFill");
    const textColor = makeA("srgbClr");
    textColor.setAttribute("val", index === 0 ? "0F172A" : "475569");
    textFill.appendChild(textColor);
    rPr.appendChild(textFill);
    run.appendChild(rPr);
    const t = makeA("t");
    t.textContent = text;
    run.appendChild(t);
    paragraph.appendChild(run);
    txBody.appendChild(paragraph);
  }
  shape.appendChild(txBody);
  return shape;
}

/**
 * 评估 pptx-viewer 能力后补齐不可见图形：
 * - 不支持的图表类型 → 带标题与系列数据摘要的占位文本框；
 * - SmartArt 图示 → 从 diagramData/Layout 提取文本降级为文本框；
 * - a:tbl 表格由 viewer 直接渲染，保持原样。
 */
function normalizeGraphicFrameFallbacks(
  doc: Document,
  context: SlideNormalizeContext,
): boolean {
  let changed = false;
  for (const frame of Array.from(
    doc.getElementsByTagNameNS("*", "graphicFrame"),
  )) {
    const graphicData = frame.getElementsByTagNameNS("*", "graphicData")[0];
    if (!graphicData) continue;
    if (graphicData.getElementsByTagNameNS("*", "tbl").length > 0) continue;
    const chartEl = graphicData.getElementsByTagNameNS("*", "chart")[0];
    if (chartEl) {
      const rid = xmlAttr(chartEl, "id") ?? "";
      const chartPath = rid ? context.resolveTarget(rid) : undefined;
      const chartXml = chartPath ? context.getFileText(chartPath) : undefined;
      if (chartXml && isSupportedPptxChart(chartXml)) continue;
      const title = chartXml ? extractChartTitle(chartXml) ?? "图表" : "图表";
      const summaries = chartXml ? extractChartSeriesSummary(chartXml) : [];
      const lines =
        summaries.length > 0 ? summaries : ["暂不支持预览此图表类型"];
      const replacement = createFallbackTextShape(doc, frame, [title, ...lines]);
      if (replacement && frame.parentNode) {
        frame.parentNode.replaceChild(replacement, frame);
        changed = true;
      }
      continue;
    }
    const uri = xmlAttr(graphicData, "uri") ?? "";
    const relIds = graphicData.getElementsByTagNameNS("*", "relIds")[0];
    if (uri.includes("diagram") || relIds) {
      let texts: string[] = [];
      if (relIds) {
        for (const attrName of ["dm", "lo"]) {
          const rid = xmlAttr(relIds, attrName);
          if (!rid) continue;
          const path = context.resolveTarget(rid);
          const xml = path ? context.getFileText(path) : undefined;
          if (!xml) continue;
          const extracted = extractDiagramTexts(xml);
          if (extracted.length > 0) {
            texts = extracted;
            break;
          }
        }
      }
      const replacement = createFallbackTextShape(doc, frame, [
        ...(texts.length > 0 ? texts : ["SmartArt 图示"]),
      ]);
      if (replacement && frame.parentNode) {
        frame.parentNode.replaceChild(replacement, frame);
        changed = true;
      }
      continue;
    }
    const oleObj = graphicData.getElementsByTagNameNS("*", "oleObj")[0];
    if (oleObj || uri.toLowerCase().includes("ole")) {
      const label =
        (oleObj ? xmlAttr(oleObj, "name") : undefined) ??
        (oleObj ? xmlAttr(oleObj, "progId") : undefined) ??
        "嵌入对象";
      const replacement = createFallbackTextShape(doc, frame, [
        "嵌入对象",
        label,
      ]);
      if (replacement && frame.parentNode) {
        frame.parentNode.replaceChild(replacement, frame);
        changed = true;
      }
    }
  }
  return changed;
}

/** 视频/音频等媒体元素无法播放：替换为带名称的可见占位框 */
function normalizeMediaFallbacks(doc: Document): boolean {
  let changed = false;
  for (const pic of Array.from(doc.getElementsByTagNameNS("*", "pic"))) {
    const video = pic.getElementsByTagNameNS("*", "videoFile")[0];
    const audio = pic.getElementsByTagNameNS("*", "audioFile")[0];
    const media = pic.getElementsByTagNameNS("*", "media")[0];
    if (!video && !audio && !media) continue;
    const cNvPr = pic.getElementsByTagNameNS("*", "cNvPr")[0];
    const rawName = cNvPr
      ? xmlAttr(cNvPr, "descr") ?? xmlAttr(cNvPr, "name")
      : undefined;
    const name = rawName?.trim() ?? "";
    const kind = video ? "视频" : audio ? "音频" : "媒体";
    const title = name ? `${kind}：${name}` : `${kind}媒体`;
    const replacement = createFallbackTextShape(doc, pic, [
      title,
      "预览中暂不播放媒体文件",
    ]);
    if (replacement && pic.parentNode) {
      pic.parentNode.replaceChild(replacement, pic);
      changed = true;
    }
  }
  return changed;
}

/** 建立「幻灯片包内路径 → 展示顺序下标」映射（供内部幻灯片链接改写） */
function buildSlideOrderMap(
  files: Record<string, Uint8Array>,
): Map<string, number> {
  const map = new Map<string, number>();
  const presentationBytes = files["ppt/presentation.xml"];
  const relsBytes = files["ppt/_rels/presentation.xml.rels"];
  if (!presentationBytes || !relsBytes) return map;
  const rels = parsePartRelationships(
    strFromU8(relsBytes),
    "ppt/presentation.xml",
  );
  const presentationXml = strFromU8(presentationBytes);
  let index = 0;
  for (const match of presentationXml.matchAll(/<(?:\w+:)?sldId\b[^>]*>/g)) {
    const rid = /\br:id="([^"]*)"/.exec(match[0])?.[1];
    const target = rid ? rels.get(rid) : undefined;
    if (target) {
      if (!map.has(target)) map.set(target, index);
      index += 1;
    }
  }
  return map;
}

/** 把 slide rels 中指向其它幻灯片的内部链接改写成 `#pptx-slide-N` 标记 */
function rewriteSlideJumpTargets(
  relsXml: string,
  relsPath: string,
  slideOrder: Map<string, number>,
): string {
  const imageRelsMatch = /^ppt\/slides\/_rels\/([^/]+)\.xml\.rels$/i.exec(
    relsPath,
  );
  if (!imageRelsMatch) return relsXml;
  return relsXml.replace(/<Relationship\b[^>]*>/g, (tag) => {
    const type = /\bType="([^"]*)"/.exec(tag)?.[1] ?? "";
    if (!type.endsWith("/slide")) return tag;
    const target = /\bTarget="([^"]*)"/.exec(tag)?.[1];
    if (!target || target.startsWith("#")) return tag;
    const resolved = resolvePartTarget("ppt/slides/placeholder.xml", target);
    const index = slideOrder.get(resolved);
    if (index === undefined) return tag;
    return tag.replace(/\bTarget="[^"]*"/, `Target="#pptx-slide-${index}"`);
  });
}

/** 展开分组/烘焙坐标、规范化竖排与 autofit，并为不可渲染图形补占位文本 */
function normalizeSlideShapeXml(
  xml: string,
  context?: SlideNormalizeContext,
): string {
  const unwrapped = unwrapAlternateContent(xml);
  const hasGroups = /<(?:[\w-]+:)?grpSp\b/.test(unwrapped);
  const hasVerticalText = VERTICAL_BODY_PATTERN.test(unwrapped);
  const hasTextWarp = TEXT_WARP_PATTERN.test(unwrapped);
  const hasAutofitReduction = NORM_AUTOFIT_REDUCTION_PATTERN.test(unwrapped);
  const hasGraphicFrames = /<(?:[\w-]+:)?graphicFrame\b/.test(unwrapped);
  const hasMedia = /<(?:[\w-]+:)?(?:videoFile|audioFile|media)\b/.test(unwrapped);
  if (
    !hasGroups &&
    !hasVerticalText &&
    !hasTextWarp &&
    !hasAutofitReduction &&
    !hasMedia &&
    (!context || !hasGraphicFrames)
  ) {
    return unwrapped;
  }
  try {
    const doc = new DOMParser().parseFromString(unwrapped, "application/xml");
    if (doc.getElementsByTagName("parsererror").length > 0) return unwrapped;
    let changed = false;
    if (hasGroups) {
      for (const spTree of Array.from(
        doc.getElementsByTagNameNS("*", "spTree"),
      )) {
        if (flattenGroupShapes(spTree)) changed = true;
      }
    }
    if (hasVerticalText && normalizeVerticalTextBodies(doc)) changed = true;
    if (hasTextWarp && normalizeTextWarpMarkers(doc)) changed = true;
    if (
      hasAutofitReduction &&
      normalizeNormAutofitLineSpacing(doc)
    ) {
      changed = true;
    }
    if (
      context &&
      hasGraphicFrames &&
      normalizeGraphicFrameFallbacks(doc, context)
    ) {
      changed = true;
    }
    if (hasMedia && normalizeMediaFallbacks(doc)) changed = true;
    return changed ? new XMLSerializer().serializeToString(doc) : unwrapped;
  } catch {
    // @ignore-catch — XML 结构异常时保留原始幻灯片 XML，交由 pptx-viewer 自行处理
    return unwrapped;
  }
}

/** 将 PPTX 二进制转为对 pptx-viewer 友好的预览副本（失败时原样返回）。 */
export function normalizePptxForPreview(input: ArrayBuffer): ArrayBuffer {
  let files: Record<string, Uint8Array>;
  try {
    files = unzipSync(new Uint8Array(input));
  } catch {
    // @ignore-catch — 非 zip/损坏文件交由 pptx-viewer 自行报错
    return input;
  }
  let changed = false;
  const slideOrder = buildSlideOrderMap(files);
  for (const name of Object.keys(files)) {
    if (
      name === "_rels/.rels" ||
      /^ppt\/(?:.*\/)?_rels\/[^/]+\.rels$/i.test(name)
    ) {
      const text = strFromU8(files[name]!);
      let updated = text.replace(
        /Target="(\/[^"]+)"/g,
        (_match, target: string) =>
          `Target="${toRelativePackageTarget(name, target)}"`,
      );
      if (/^ppt\/_rels\/presentation\.xml\.rels$/i.test(name)) {
        updated = reorderPresentationRelationships(updated);
      } else if (/^ppt\/slides\/_rels\/[^/]+\.xml\.rels$/i.test(name)) {
        updated = rewriteSlideJumpTargets(updated, name, slideOrder);
      }
      if (updated !== text) {
        files[name] = strToU8(updated);
        changed = true;
      }
    } else if (
      /^ppt\/(?:slides|slideLayouts|slideMasters)\/[^/]+\.xml$/i.test(name)
    ) {
      const text = strFromU8(files[name]!);
      const relsBytes = files[relsPathForPart(name)];
      const relationships = parsePartRelationships(
        relsBytes ? strFromU8(relsBytes) : undefined,
        name,
      );
      const updated = normalizeSlideShapeXml(text, {
        resolveTarget: (rid) => relationships.get(rid),
        getFileText: (path) => {
          const bytes = files[path];
          return bytes ? strFromU8(bytes) : undefined;
        },
      });
      if (updated !== text) {
        files[name] = strToU8(updated);
        changed = true;
      }
    }
  }
  if (!changed) return input;
  // 仅内存预览副本：优先速度用 store 模式重打包，避免对几十 MB 图片再次 deflate 压缩
  const zipped = zipSync(files, { level: 0 });
  return zipped.buffer.slice(
    zipped.byteOffset,
    zipped.byteOffset + zipped.byteLength,
  ) as ArrayBuffer;
}

/**
 * 将缩略图 SVG 中的 blob: 图片地址内联为 data URI。
 *
 * pptx-viewer 的图片以 blob URL 引用归档条目，`presentation.cleanup()` 会 revoke 这些 URL；
 * 序列化后的 SVG 若被缓存或立即 cleanup，图片地址就会失效（只剩空白占位）。
 * 内联后 SVG 自包含，缓存与延迟挂载均不受影响。
 */
export async function inlinePptxBlobImages(svg: string): Promise<string> {
  const blobUrls = [...new Set(svg.match(/blob:[^\s"'<>]+/g) ?? [])];
  if (blobUrls.length === 0) return svg;

  const replacements = await Promise.all(
    blobUrls.map(async (url): Promise<readonly [string, string] | null> => {
      try {
        const blob = await (await fetch(url)).blob();
        const dataUrl = await new Promise<string>((resolve, reject) => {
          const reader = new FileReader();
          reader.onload = () => resolve(String(reader.result));
          reader.onerror = () => reject(reader.error);
          reader.readAsDataURL(blob);
        });
        return [url, dataUrl] as const;
      } catch {
        // @ignore-catch — 单张图片内联失败保留原地址，不阻塞整页预览
        return null;
      }
    }),
  );

  let result = svg;
  let hasEmptyData = false;
  for (const replacement of replacements) {
    if (replacement) {
      const [url, dataUrl] = replacement;
      if (/^data:[^,]*,\s*$/.test(dataUrl)) hasEmptyData = true;
      result = result.split(url).join(dataUrl);
    }
  }
  if (hasEmptyData) {
    // 源 PPTX 的 0 字节媒体会内联为空 data URI，移除对应 image 避免出现破图图标
    result = result.replace(
      /<image\b[^>]*?\bhref="data:[^",]*,\s*"[^>]*?(?:\/>|>[\s\S]*?<\/image>)/g,
      "",
    );
  }
  return result;
}
