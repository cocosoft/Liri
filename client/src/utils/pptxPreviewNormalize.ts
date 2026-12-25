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
import {
  extractPptxCustomGeometryShapes,
  type PptxCustomGeometryShape,
} from "./pptxCustomGeometry";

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
    // 叶子带 90°/270° 旋转时，其本地宽高在分组坐标里映射到另一根轴：
    // 非等比缩放必须交换 x/y 比例，否则旋转后的形状宽度/位置会偏移（如 PPT 折弯连接箭头）。
    const rotDeg = (((leafRot / 60000) % 180) + 180) % 180;
    const quarterTurned = Math.abs(rotDeg - 90) < 0.01;
    newWidth = Math.abs(width * (quarterTurned ? scaleY : scaleX));
    newHeight = Math.abs(height * (quarterTurned ? scaleX : scaleY));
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

const GROUP_FILL_TAGS = new Set([
  "noFill",
  "solidFill",
  "gradFill",
  "pattFill",
  "blipFill",
]);

function groupOwnFill(group: Element): Element | undefined {
  const grpSpPr = xmlLocalChild(group, "grpSpPr");
  if (!grpSpPr) return undefined;
  for (const child of Array.from(grpSpPr.children)) {
    if (GROUP_FILL_TAGS.has(child.localName)) return child;
  }
  return undefined;
}

/**
 * 展开分组后叶子上的 `<a:grpFill/>`（继承分组填充）会失去来源：
 * pptx-viewer 不解析 grpFill，分组本身又被展开，图形会变成无填充。
 * 这里用最近祖先分组的填充替换 grpFill（无分组填充时显式 noFill）。
 */
function applyGroupFillToLeaf(
  leaf: Element,
  groupFill: Element | undefined,
): void {
  const spPr = xmlLocalChild(leaf, "spPr");
  if (!spPr) return;
  const grpFill = xmlLocalChild(spPr, "grpFill");
  if (!grpFill || !grpFill.parentNode) return;
  if (groupFill) {
    grpFill.parentNode.replaceChild(groupFill.cloneNode(true), grpFill);
    return;
  }
  const noFill = leaf.ownerDocument.createElementNS(
    grpFill.namespaceURI ?? "",
    grpFill.nodeName.replace(/grpFill$/, "noFill"),
  );
  grpFill.parentNode.replaceChild(noFill, grpFill);
}

function collectFlattenedGroupLeaves(
  group: Element,
  parentTransform: Affine,
  out: Element[],
  parentGroupFill?: Element,
): void {
  const transform = multiplyAffine(parentTransform, groupAffine(group));
  const groupFill = groupOwnFill(group) ?? parentGroupFill;
  for (const child of Array.from(group.children)) {
    const local = child.localName;
    if (local === "grpSp") {
      collectFlattenedGroupLeaves(child, transform, out, groupFill);
    } else if (
      local === "sp" ||
      local === "pic" ||
      local === "cxnSp" ||
      local === "graphicFrame"
    ) {
      const clone = child.cloneNode(true) as Element;
      applyAffineToLeaf(clone, transform);
      applyGroupFillToLeaf(clone, groupFill);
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
const WARP_ADJ_BITS = 25;
const WARP_ADJ_BIT_ZERO = "\u200B";
const WARP_ADJ_BIT_ONE = "\u200C";

/** 将 prstTxWarp 的 adj 值（1/60000 度）编码为零宽位串，随标记经 pptx-viewer 传递 */
export function encodePptxTextWarpAdj(adj: number): string {
  const value = Math.max(
    0,
    Math.min(2 ** WARP_ADJ_BITS - 1, Math.round(adj)),
  );
  let out = "";
  for (let i = WARP_ADJ_BITS - 1; i >= 0; i -= 1) {
    out += (value >>> i) & 1 ? WARP_ADJ_BIT_ONE : WARP_ADJ_BIT_ZERO;
  }
  return out;
}

/** 解析紧跟弧形标记的零宽 adj 位串；不存在时返回 null */
export function takePptxTextWarpAdj(
  text: string,
): { adj: number; rest: string } | null {
  if (text.length < WARP_ADJ_BITS) return null;
  let value = 0;
  for (let i = 0; i < WARP_ADJ_BITS; i += 1) {
    const ch = text[i];
    if (ch === WARP_ADJ_BIT_ZERO) value *= 2;
    else if (ch === WARP_ADJ_BIT_ONE) value = value * 2 + 1;
    else return null;
  }
  return { adj: value, rest: text.slice(WARP_ADJ_BITS) };
}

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
    let adjSuffix = "";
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
      const avLst = Array.from(warp.children).find(
        (child) => child.localName === "avLst",
      );
      const adjGd = avLst
        ? Array.from(avLst.children).find(
            (child) => child.localName === "gd" && xmlAttr(child, "name") === "adj",
          )
        : undefined;
      const adjMatch = /^\s*val\s+(-?\d+)\s*$/.exec(
        (adjGd ? xmlAttr(adjGd, "fmla") : undefined) ?? "",
      );
      if (adjMatch) adjSuffix = encodePptxTextWarpAdj(Number(adjMatch[1]));
    }
    textEl.textContent = `${marker}${adjSuffix}${textEl.textContent ?? ""}`;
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

interface PlaceholderTextStyles {
  title: Element[];
  body: Element[];
  other: Element[];
}

interface SlideNormalizeContext {
  resolveTarget: (rid: string) => string | undefined;
  getFileText: (path: string) => string | undefined;
  themeColors?: Record<string, string>;
  themeFonts?: ThemeFonts;
  defaultFontSize?: string;
  placeholderTextStyles?: PlaceholderTextStyles;
  slideNumber?: number;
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

/** DrawingML 颜色算子（pptx-viewer 只取基色，忽略这些明暗变换） */
const COLOR_NORMALIZE_PATTERN =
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
function normalizeColorTransforms(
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

function parseThemeColorScheme(xml: string): Record<string, string> {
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

interface ThemeFonts {
  major: ThemeFontSet;
  minor: ThemeFontSet;
}

/** 解析主题字体方案；pptx-viewer 只读全局首个主题的 latin，多主题文稿会取错字体 */
function parseThemeFontScheme(xml: string): ThemeFonts | undefined {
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
function normalizeThemeFontReferences(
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
function preferSvgBlipSources(
  doc: Document,
  context?: SlideNormalizeContext,
): boolean {
  let changed = false;
  for (const blip of Array.from(doc.getElementsByTagNameNS("*", "blip"))) {
    const svgBlip = Array.from(
      blip.getElementsByTagNameNS("*", "svgBlip"),
    ).find((node) => node.localName === "svgBlip");
    if (!svgBlip) continue;
    const embed = xmlAttr(svgBlip, "embed");
    if (!embed) continue;
    if (context?.resolveTarget && !context.resolveTarget(embed)) continue;
    const embedAttr = Array.from(blip.attributes).find(
      (attr) => attr.localName === "embed",
    );
    if (!embedAttr || embedAttr.value === embed) continue;
    blip.setAttribute(embedAttr.name, embed);
    changed = true;
  }
  return changed;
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
  const hasColorTransforms = COLOR_NORMALIZE_PATTERN.test(unwrapped);
  const hasTextBodies = TEXT_BODY_PATTERN.test(unwrapped);
  const hasWingdingsBullets =
    /<(?:[\w-]+:)?buFont\b[^>]*typeface="Wingdings"/i.test(unwrapped);
  const hasSvgBlips = /<(?:[\w-]+:)?svgBlip\b/.test(unwrapped);
  const hasPresetStyles = /<(?:[\w-]+:)?(?:lnRef|fillRef)\b/.test(unwrapped);
  const hasGradientStroke =
    /<(?:[\w-]+:)?ln\b[^>]*>[\s\S]{0,200}?<(?:[\w-]+:)?gradFill\b/.test(
      unwrapped,
    );
  const hasPresetGeometryRewrites =
    /<(?:[\w-]+:)?prstGeom\b[^>]*\bprst="(?:bentArrow|flowChartOffpageConnector|arc)"/.test(
      unwrapped,
    );
  const hasLineSpacing = /<(?:[\w-]+:)?lnSpc\b/.test(unwrapped);
  const hasPresetDashes =
    /<(?:[\w-]+:)?prstDash\b[^>]*\bval="(?:sys|lg)/.test(unwrapped);
  const hasNoWrapText = /<(?:[\w-]+:)?bodyPr\b[^>]*\bwrap="none"/.test(
    unwrapped,
  );
  if (
    !hasGroups &&
    !hasVerticalText &&
    !hasTextWarp &&
    !hasAutofitReduction &&
    !hasMedia &&
    !hasColorTransforms &&
    !hasTextBodies &&
    !hasWingdingsBullets &&
    !hasSvgBlips &&
    !hasPresetStyles &&
    !hasGradientStroke &&
    !hasPresetGeometryRewrites &&
    !hasPresetDashes &&
    !hasNoWrapText &&
    !hasLineSpacing &&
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
    const stylesMaterialized = hasTextBodies && materializeListStyle(doc, context);
    if (stylesMaterialized) changed = true;
    if (hasTextBodies && materializeAutoNumberBullets(doc)) changed = true;
    if (
      context?.themeFonts &&
      normalizeThemeFontReferences(doc, context.themeFonts)
    ) {
      changed = true;
    }
    if (
      context?.slideNumber &&
      hasTextBodies &&
      normalizeSlideNumberFields(doc, context.slideNumber)
    ) {
      changed = true;
    }
    if (hasTextBodies && dropEmptyParagraphBullets(doc)) changed = true;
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
    if (hasSvgBlips && preferSvgBlipSources(doc, context)) changed = true;
    // 先展开 style 引用（fillRef/lnRef/fontRef、渐变描边）再做颜色烘焙，
    // 使引用里带 lumMod/lumOff/shade 的颜色也能按所属主题正确换算
    if (resolvePresetStylePaint(doc)) changed = true;
    if (
      hasColorTransforms &&
      normalizeColorTransforms(doc, context?.themeColors ?? {})
    ) {
      changed = true;
    }
    if (
      hasTextBodies &&
      normalizeDefaultRunFontSize(
        doc,
        context?.defaultFontSize ?? DEFAULT_RUN_FONT_SIZE,
      )
    ) {
      changed = true;
    }
    if (hasWingdingsBullets && normalizeWingdingsBullets(doc)) changed = true;
    if (hasTextBodies && normalizeTextGradientFill(doc)) changed = true;
    if (hasTextBodies && preserveTextEdgeSpaces(doc)) changed = true;
    if (hasTextBodies && markJustifiedParagraphs(doc)) changed = true;
    if (hasNoWrapText && markNoWrapTextBodies(doc)) changed = true;
    if (hasPresetDashes && normalizePresetDashes(doc)) {
      changed = true;
    }
    if (hasPresetGeometryRewrites && normalizePresetGeometries(doc)) {
      changed = true;
    }
    if (
      (hasLineSpacing || hasAutofitReduction || stylesMaterialized) &&
      normalizeLineSpacing(doc)
    ) {
      changed = true;
    }
    return changed ? new XMLSerializer().serializeToString(doc) : unwrapped;
  } catch {
    // @ignore-catch — XML 结构异常时保留原始幻灯片 XML，交由 pptx-viewer 自行处理
    return unwrapped;
  }
}

/**
 * PowerPoint 的百分比行距以「单倍行距 = 1.2em」为基准（100%=1.2em、150%=1.8em），
 * pptx-viewer 直接把 spcPct 当 CSS line-height 倍数 ⇒ 所有显式百分比行距偏紧。
 * 这里把 spcPct 乘以 1.2 预编码为等效 CSS 倍数；spcPts（固定磅值）按段落字号折算成比例。
 */
function normalizeLineSpacing(doc: Document): boolean {
  let changed = false;
  for (const lnSpc of Array.from(doc.getElementsByTagNameNS("*", "lnSpc"))) {
    const spcPct = xmlLocalChild(lnSpc, "spcPct");
    if (spcPct) {
      const val = Number(xmlAttr(spcPct, "val"));
      if (Number.isFinite(val) && val > 0) {
        const scaled = Math.round(val * 1.2);
        if (String(scaled) !== xmlAttr(spcPct, "val")) {
          spcPct.setAttribute("val", String(scaled));
          changed = true;
        }
      }
      continue;
    }
    const spcPts = xmlLocalChild(lnSpc, "spcPts");
    if (!spcPts) continue;
    const ptsVal = Number(xmlAttr(spcPts, "val"));
    if (!Number.isFinite(ptsVal) || ptsVal <= 0) continue;
    // lnSpc 的父级是 pPr，再上一级才是段落 a:p
    const pPr = lnSpc.parentElement;
    const paragraph =
      pPr && pPr.localName !== "p" ? pPr.parentElement : pPr;
    let maxSz = 0;
    if (paragraph) {
      for (const rPr of Array.from(paragraph.getElementsByTagNameNS("*", "rPr"))) {
        const sz = Number(xmlAttr(rPr, "sz") ?? "0");
        if (Number.isFinite(sz) && sz > maxSz) maxSz = sz;
      }
    }
    if (maxSz <= 0) maxSz = 1800;
    const pct = Math.max(1, Math.round((ptsVal / maxSz) * 100000));
    const replacement = doc.createElementNS(
      spcPts.namespaceURI ?? "",
      spcPts.nodeName.replace(/[^:]+$/, "spcPct"),
    );
    replacement.setAttribute("val", String(pct));
    lnSpc.replaceChild(replacement, spcPts);
    changed = true;
  }
  return changed;
}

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

function parseMasterTextStyles(xml: string): PlaceholderTextStyles | undefined {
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

function cloneSourceIntoDoc(doc: Document, source: Element): Element {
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
function materializeListStyle(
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
function materializeAutoNumberBullets(doc: Document): boolean {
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

function resolveThemePathForPart(
  files: Record<string, Uint8Array>,
  partPath: string,
): string | undefined {
  if (/\/slideMasters\//i.test(partPath)) {
    return findRelatedPart(files, partPath, "/theme");
  }
  const layout = /\/slideLayouts\//i.test(partPath)
    ? partPath
    : findRelatedPart(files, partPath, "/slideLayout");
  const master = layout
    ? findRelatedPart(files, layout, "/slideMaster")
    : undefined;
  return master ? findRelatedPart(files, master, "/theme") : undefined;
}

function resolveThemeColorsForPart(
  files: Record<string, Uint8Array>,
  partPath: string,
  cache: Map<string, Record<string, string>>,
): Record<string, string> {
  const themePath = resolveThemePathForPart(files, partPath);
  if (!themePath) return {};
  const cached = cache.get(themePath);
  if (cached) return cached;
  const bytes = files[themePath];
  const colors = bytes ? parseThemeColorScheme(strFromU8(bytes)) : {};
  cache.set(themePath, colors);
  return colors;
}

function resolveThemeFontsForPart(
  files: Record<string, Uint8Array>,
  partPath: string,
  cache: Map<string, ThemeFonts | undefined>,
): ThemeFonts | undefined {
  const themePath = resolveThemePathForPart(files, partPath);
  if (!themePath) return undefined;
  if (cache.has(themePath)) return cache.get(themePath);
  const bytes = files[themePath];
  const fonts = bytes ? parseThemeFontScheme(strFromU8(bytes)) : undefined;
  cache.set(themePath, fonts);
  return fonts;
}

/**
 * pptx-viewer 忽略 `<a:fld type="slidenum">`（无缓存文字），页码只剩两侧装饰符；
 * 预览时按当前页序号补成普通文本 run。
 */
function normalizeSlideNumberFields(doc: Document, slideNumber: number): boolean {
  let changed = false;
  for (const fld of Array.from(doc.getElementsByTagNameNS("*", "fld"))) {
    if (xmlAttr(fld, "type") !== "slidenum") continue;
    const parent = fld.parentNode;
    if (!parent) continue;
    const ns = fld.namespaceURI ?? "";
    const create = (name: string): Element =>
      ns ? doc.createElementNS(ns, name) : doc.createElement(name);
    const run = create("a:r");
    const rPr = xmlLocalChild(fld, "rPr");
    if (rPr) run.appendChild(rPr.cloneNode(true));
    const t = create("a:t");
    t.textContent = String(slideNumber);
    run.appendChild(t);
    parent.replaceChild(run, fld);
    changed = true;
  }
  return changed;
}

/** pptx-viewer 只识别 dash/dot/dashDot，其余系统预设虚线会退化为实线 */
const PRESET_DASH_FALLBACKS: Record<string, string> = {
  sysDash: "dash",
  sysDot: "dot",
  lgDash: "dash",
  lgDashDot: "dashDot",
  lgDashDotDot: "dashDot",
  sysDashDot: "dashDot",
  sysDashDotDot: "dashDot",
};

function normalizePresetDashes(doc: Document): boolean {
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

const TEXT_BODY_PATTERN = /<(?:[\w-]+:)?txBody\b/;
/** DrawingML 未指定字号时的默认值（18pt），与 PowerPoint 母版 otherStyle 一致 */
const DEFAULT_RUN_FONT_SIZE = "1800";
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

function normalizeWingdingsBullets(doc: Document): boolean {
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
function dropEmptyParagraphBullets(doc: Document): boolean {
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

const TEXT_FILL_COLOR_NODES = new Set([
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
function normalizePresetGeometries(doc: Document): boolean {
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

function resolvePresetStylePaint(doc: Document): boolean {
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
export const PPTX_EDGE_SPACE_MARKER = "\uE000";

function preserveTextEdgeSpaces(doc: Document): boolean {
  let changed = false;
  for (const textEl of Array.from(doc.getElementsByTagNameNS("*", "t"))) {
    const text = textEl.textContent ?? "";
    if (!/^ +| +$/.test(text)) continue;
    const replaced = text
      .replace(/^ +/, (spaces) => PPTX_EDGE_SPACE_MARKER.repeat(spaces.length))
      .replace(/ +$/, (spaces) => PPTX_EDGE_SPACE_MARKER.repeat(spaces.length));
    if (replaced !== text) {
      textEl.textContent = replaced;
      changed = true;
    }
  }
  return changed;
}

/**
 * pptx-viewer 能解析 algn="just" 为 justify，但生成段落 DOM 时只处理 center/right，
 * 两端对齐在 DOM 里丢失。在首段文字前插入零宽标记，SVG 后处理阶段还原为
 * `text-align: justify` 并把标记剥离。
 */
export const PPTX_JUSTIFY_MARKER = "\u2060";

/** wrap="none" 文本体零宽标记：pptx-viewer 忽略 bodyPr@wrap，由文本适配层据此禁用折行 */
export const PPTX_NO_WRAP_MARKER = "\u2063";

function markNoWrapTextBodies(doc: Document): boolean {
  let changed = false;
  for (const bodyPr of Array.from(
    doc.getElementsByTagNameNS("*", "bodyPr"),
  )) {
    if (xmlAttr(bodyPr, "wrap") !== "none") continue;
    const txBody = bodyPr.parentNode as Element | null;
    if (!txBody?.getElementsByTagNameNS) continue;
    for (const t of Array.from(txBody.getElementsByTagNameNS("*", "t"))) {
      const value = t.textContent ?? "";
      if (!value || value.startsWith(PPTX_NO_WRAP_MARKER)) continue;
      t.textContent = PPTX_NO_WRAP_MARKER + value;
      changed = true;
      break;
    }
  }
  return changed;
}

function markJustifiedParagraphs(doc: Document): boolean {
  let changed = false;
  for (const txBody of Array.from(doc.getElementsByTagNameNS("*", "txBody"))) {
    const bodyPr = xmlLocalChild(txBody, "bodyPr");
    if (bodyPr && xmlLocalChild(bodyPr, "prstTxWarp")) continue;
    for (const paragraph of Array.from(txBody.children)) {
      if (paragraph.localName !== "p") continue;
      const pPr = xmlLocalChild(paragraph, "pPr");
      if (!pPr || xmlAttr(pPr, "algn") !== "just") continue;
      const firstText = Array.from(
        paragraph.getElementsByTagNameNS("*", "t"),
      )[0];
      if (!firstText) continue;
      const text = firstText.textContent ?? "";
      if (!text.trim() || text.startsWith(PPTX_JUSTIFY_MARKER)) continue;
      firstText.textContent = PPTX_JUSTIFY_MARKER + text;
      changed = true;
    }
  }
  return changed;
}

/**
 * pptx-viewer 解析 run 颜色时只看 solidFill，文字渐变填充（rPr/gradFill）会被忽略、
 * 退化成默认黑色（蓝色渐变标题变黑字）。这里取渐变首个色标近似为纯色填充。
 */
function normalizeTextGradientFill(doc: Document): boolean {
  let changed = false;
  for (const rPr of Array.from(doc.getElementsByTagNameNS("*", "rPr"))) {
    const gradFill = xmlLocalChild(rPr, "gradFill");
    if (!gradFill) continue;
    const gsLst = xmlLocalChild(gradFill, "gsLst");
    const firstStop = gsLst ? xmlLocalChild(gsLst, "gs") : undefined;
    if (!firstStop) continue;
    const colorNode = Array.from(firstStop.children).find((child) =>
      TEXT_FILL_COLOR_NODES.has(child.localName),
    );
    if (!colorNode) continue;
    const solidFill = doc.createElementNS(
      gradFill.namespaceURI ?? "",
      gradFill.nodeName.replace(/[^:]+$/, "solidFill"),
    );
    solidFill.appendChild(colorNode.cloneNode(true));
    rPr.replaceChild(solidFill, gradFill);
    changed = true;
  }
  return changed;
}

function isPlaceholderShape(shape: Element): boolean {
  for (const child of Array.from(shape.children)) {
    if (child.localName !== "nvSpPr" && child.localName !== "nvCxnSpPr") continue;
    const nvPr = xmlLocalChild(child, "nvPr");
    if (nvPr && xmlLocalChild(nvPr, "ph")) return true;
  }
  return false;
}

/**
 * pptx-viewer 只对占位符套用母版文本样式；非占位符文本框与表格单元格里未写 sz 的 run
 * 会落到浏览器默认 16px，而 PowerPoint 默认取母版 otherStyle / 18pt（视觉偏小）。
 * 这里为缺省 sz 的 run 补上默认字号（占位符保持交给母版样式继承）。
 */
function normalizeDefaultRunFontSize(
  doc: Document,
  defaultFontSize: string,
): boolean {
  let changed = false;
  for (const txBody of Array.from(doc.getElementsByTagNameNS("*", "txBody"))) {
    const parent = txBody.parentElement;
    if (!parent) continue;
    const isShape = parent.localName === "sp" || parent.localName === "cxnSp";
    const isTableCell = parent.localName === "tc";
    if (!isShape && !isTableCell) continue;
    if (isShape && isPlaceholderShape(parent)) continue;
    for (const paragraph of Array.from(txBody.children)) {
      if (paragraph.localName !== "p") continue;
      const pPr = xmlLocalChild(paragraph, "pPr");
      const pDefRPr = pPr ? xmlLocalChild(pPr, "defRPr") : undefined;
      const fallbackSz =
        (pDefRPr ? xmlAttr(pDefRPr, "sz") : undefined) ?? defaultFontSize;
      if (!fallbackSz) continue;
      for (const child of Array.from(paragraph.children)) {
        if (child.localName !== "r" && child.localName !== "fld") continue;
        let rPr = xmlLocalChild(child, "rPr");
        if (rPr && xmlAttr(rPr, "sz")) continue;
        if (!rPr) {
          const prefix = child.nodeName.includes(":")
            ? `${child.nodeName.split(":")[0]}:`
            : "";
          rPr = child.ownerDocument.createElementNS(
            child.namespaceURI ?? "",
            `${prefix}rPr`,
          );
          child.insertBefore(rPr, child.firstChild);
        }
        rPr.setAttribute("sz", fallbackSz);
        changed = true;
      }
    }
  }
  return changed;
}

function resolveDefaultFontSizeForPart(
  files: Record<string, Uint8Array>,
  partPath: string,
  cache: Map<string, string>,
): string {
  let masterPath: string | undefined;
  if (/\/slideMasters\//i.test(partPath)) {
    masterPath = partPath;
  } else if (/\/slideLayouts\//i.test(partPath)) {
    masterPath = findRelatedPart(files, partPath, "/slideMaster");
  } else {
    const layout = findRelatedPart(files, partPath, "/slideLayout");
    masterPath = layout
      ? findRelatedPart(files, layout, "/slideMaster")
      : undefined;
  }
  if (!masterPath) return DEFAULT_RUN_FONT_SIZE;
  const cached = cache.get(masterPath);
  if (cached) return cached;
  const bytes = files[masterPath];
  let size = DEFAULT_RUN_FONT_SIZE;
  if (bytes) {
    const doc = new DOMParser().parseFromString(strFromU8(bytes), "application/xml");
    if (doc.getElementsByTagName("parsererror").length === 0) {
      const txStyles = doc.getElementsByTagNameNS("*", "txStyles")[0];
      const otherStyle = txStyles
        ? xmlLocalChild(txStyles, "otherStyle")
        : undefined;
      const lvl1 = otherStyle
        ? xmlLocalChild(otherStyle, "lvl1pPr")
        : undefined;
      const defRPr = lvl1 ? xmlLocalChild(lvl1, "defRPr") : undefined;
      const sz = defRPr ? xmlAttr(defRPr, "sz") : undefined;
      if (sz && Number(sz) > 0) size = sz;
    }
  }
  cache.set(masterPath, size);
  return size;
}

const SLIDE_NUMBER_TOKEN = "@@LIRI_SLIDE_NUMBER@@";

/**
 * pptx-viewer 只按页渲染幻灯片自身 XML；页码字段（`a:fld type="slidenum"`）常放在
 * 版式（layout）里由该版式所有页共用，且无缓存文字时会被忽略。
 * 这里把版式里的页码形状做成带占位符的模板，逐页注入到幻灯片 spTree 并按页序填数字。
 */
function buildLayoutSlideNumberTemplate(
  files: Record<string, Uint8Array>,
  layoutPath: string,
  masterPath: string | undefined,
  cache: Map<string, string | undefined>,
): string | undefined {
  if (cache.has(layoutPath)) return cache.get(layoutPath);
  const layoutBytes = files[layoutPath];
  if (!layoutBytes) {
    cache.set(layoutPath, undefined);
    return undefined;
  }
  const layoutXml = strFromU8(layoutBytes);
  if (!/type="slidenum"/.test(layoutXml)) {
    cache.set(layoutPath, undefined);
    return undefined;
  }
  const layoutDoc = new DOMParser().parseFromString(
    layoutXml,
    "application/xml",
  );
  if (layoutDoc.getElementsByTagName("parsererror").length > 0) {
    cache.set(layoutPath, undefined);
    return undefined;
  }
  let masterXfrm: Element | undefined;
  if (masterPath && files[masterPath]) {
    const masterDoc = new DOMParser().parseFromString(
      strFromU8(files[masterPath]!),
      "application/xml",
    );
    for (const sp of Array.from(
      masterDoc.getElementsByTagNameNS("*", "sp"),
    )) {
      const ph = Array.from(sp.getElementsByTagNameNS("*", "ph")).find(
        (el) => xmlAttr(el, "type") === "sldNum",
      );
      if (!ph) continue;
      const spPr = xmlLocalChild(sp, "spPr");
      const xfrm = spPr ? xmlLocalChild(spPr, "xfrm") : undefined;
      if (xfrm) masterXfrm = xfrm;
      break;
    }
  }
  const serialized: string[] = [];
  const serializer = new XMLSerializer();
  for (const sp of Array.from(layoutDoc.getElementsByTagNameNS("*", "sp"))) {
    const fld = Array.from(sp.getElementsByTagNameNS("*", "fld")).find(
      (el) => xmlAttr(el, "type") === "slidenum",
    );
    if (!fld) continue;
    const clone = sp.cloneNode(true) as Element;
    const cloneFld = Array.from(
      clone.getElementsByTagNameNS("*", "fld"),
    ).find((el) => xmlAttr(el, "type") === "slidenum");
    if (!cloneFld || !cloneFld.parentNode) continue;
    const ns = cloneFld.namespaceURI ?? "";
    const run = ns
      ? cloneFld.ownerDocument.createElementNS(ns, "a:r")
      : cloneFld.ownerDocument.createElement("a:r");
    const rPr = xmlLocalChild(cloneFld, "rPr");
    if (rPr) run.appendChild(rPr.cloneNode(true));
    const t = ns
      ? cloneFld.ownerDocument.createElementNS(ns, "a:t")
      : cloneFld.ownerDocument.createElement("a:t");
    t.textContent = SLIDE_NUMBER_TOKEN;
    run.appendChild(t);
    cloneFld.parentNode.replaceChild(run, cloneFld);
    const spPr = xmlLocalChild(clone, "spPr");
    if (spPr && !xmlLocalChild(spPr, "xfrm") && masterXfrm) {
      spPr.appendChild(cloneSourceIntoDoc(clone.ownerDocument, masterXfrm));
    }
    // 去掉占位符标记，作为普通文本框渲染，避免依赖版式占位符匹配
    const ph = clone.getElementsByTagNameNS("*", "ph")[0];
    if (ph?.parentNode) ph.parentNode.removeChild(ph);
    serialized.push(serializer.serializeToString(clone));
  }
  const template = serialized.length > 0 ? serialized.join("") : undefined;
  cache.set(layoutPath, template);
  return template;
}

function injectInheritedSlideNumbers(
  slideXml: string,
  files: Record<string, Uint8Array>,
  slidePart: string,
  slideNumber: number,
  cache: Map<string, string | undefined>,
): string {
  if (slideNumber <= 0 || /type="slidenum"/.test(slideXml)) return slideXml;
  const layoutPath = findRelatedPart(files, slidePart, "/slideLayout");
  if (!layoutPath) return slideXml;
  const masterPath = findRelatedPart(files, layoutPath, "/slideMaster");
  const template = buildLayoutSlideNumberTemplate(
    files,
    layoutPath,
    masterPath,
    cache,
  );
  if (!template) return slideXml;
  const closing = slideXml.search(/<\/(?:[\w-]+:)?spTree>/);
  if (closing < 0) return slideXml;
  return (
    slideXml.slice(0, closing) +
    template.split(SLIDE_NUMBER_TOKEN).join(String(slideNumber)) +
    slideXml.slice(closing)
  );
}

function findRelatedPart(
  files: Record<string, Uint8Array>,
  partPath: string,
  typeSuffix: string,
): string | undefined {
  const relsBytes = files[relsPathForPart(partPath)];
  if (!relsBytes) return undefined;
  const relsXml = strFromU8(relsBytes);
  for (const match of relsXml.matchAll(/<Relationship\b[^>]*>/g)) {
    const tag = match[0];
    const type = /\bType="([^"]*)"/.exec(tag)?.[1] ?? "";
    if (!type.endsWith(typeSuffix)) continue;
    const target = /\bTarget="([^"]*)"/.exec(tag)?.[1];
    if (target) return resolvePartTarget(partPath, target);
  }
  return undefined;
}

export interface PreparedPptxPreview {
  buffer: ArrayBuffer;
  /** 按幻灯片展示顺序下标归集的自定义几何（含母版/版式继承的 custGeom） */
  customGeometry: Map<number, PptxCustomGeometryShape[]>;
}

/**
 * 将 PPTX 二进制转为对 pptx-viewer 友好的预览副本（失败时原样返回），
 * 并附带从规范化后的 XML 提取的 custGeom 路径（供渲染后替换占位矩形）。
 */
export function preparePptxForPreview(
  input: ArrayBuffer,
): PreparedPptxPreview {
  let files: Record<string, Uint8Array>;
  try {
    files = unzipSync(new Uint8Array(input));
  } catch {
    // @ignore-catch — 非 zip/损坏文件交由 pptx-viewer 自行报错
    return { buffer: input, customGeometry: new Map() };
  }
  let changed = false;
  const slideOrder = buildSlideOrderMap(files);
  const themeCache = new Map<string, Record<string, string>>();
  const themeFontCache = new Map<string, ThemeFonts | undefined>();
  const defaultFontSizeCache = new Map<string, string>();
  const masterTextStylesCache = new Map<
    string,
    PlaceholderTextStyles | undefined
  >();
  // 版式级页码模板（含 @@LIRI_SLIDE_NUMBER@@ 占位符），避免逐页重复解析
  const slideNumberTemplateCache = new Map<string, string | undefined>();
  const resolvePlaceholderTextStylesForPart = (
    partPath: string,
  ): PlaceholderTextStyles | undefined => {
    if (/\/slideMasters\//i.test(partPath)) return undefined;
    const layout = /\/slideLayouts\//i.test(partPath)
      ? partPath
      : findRelatedPart(files, partPath, "/slideLayout");
    const master = layout
      ? findRelatedPart(files, layout, "/slideMaster")
      : undefined;
    if (!master) return undefined;
    if (masterTextStylesCache.has(master)) {
      return masterTextStylesCache.get(master);
    }
    const bytes = files[master];
    const styles = bytes
      ? parseMasterTextStyles(strFromU8(bytes))
      : undefined;
    masterTextStylesCache.set(master, styles);
    return styles;
  };
  const partCustomGeometry = new Map<string, PptxCustomGeometryShape[]>();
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
      const slideNumber = /^ppt\/slides\/[^/]+\.xml$/i.test(name)
        ? (slideOrder.get(name) ?? -1) + 1
        : undefined;
      const withSlideNumbers =
        slideNumber !== undefined
          ? injectInheritedSlideNumbers(
              text,
              files,
              name,
              slideNumber,
              slideNumberTemplateCache,
            )
          : text;
      const updated = normalizeSlideShapeXml(withSlideNumbers, {
        resolveTarget: (rid) => relationships.get(rid),
        getFileText: (path) => {
          const bytes = files[path];
          return bytes ? strFromU8(bytes) : undefined;
        },
        themeColors: resolveThemeColorsForPart(files, name, themeCache),
        themeFonts: resolveThemeFontsForPart(files, name, themeFontCache),
        slideNumber,
        defaultFontSize: resolveDefaultFontSizeForPart(
          files,
          name,
          defaultFontSizeCache,
        ),
        placeholderTextStyles: resolvePlaceholderTextStylesForPart(name),
      });
      if (updated !== text) {
        files[name] = strToU8(updated);
        changed = true;
      }
      const shapes = extractPptxCustomGeometryShapes(updated);
      if (shapes.length > 0) partCustomGeometry.set(name, shapes);
    }
  }
  const customGeometry = new Map<number, PptxCustomGeometryShape[]>();
  if (partCustomGeometry.size > 0) {
    for (const [slidePath, index] of slideOrder) {
      const layoutPath = findRelatedPart(files, slidePath, "/slideLayout");
      const masterPath = layoutPath
        ? findRelatedPart(files, layoutPath, "/slideMaster")
        : undefined;
      const shapes: PptxCustomGeometryShape[] = [
        ...(masterPath ? partCustomGeometry.get(masterPath) ?? [] : []),
        ...(layoutPath ? partCustomGeometry.get(layoutPath) ?? [] : []),
        ...(partCustomGeometry.get(slidePath) ?? []),
      ];
      if (shapes.length > 0) customGeometry.set(index, shapes);
    }
  }
  if (!changed) return { buffer: input, customGeometry };
  // 仅内存预览副本：优先速度用 store 模式重打包，避免对几十 MB 图片再次 deflate 压缩
  const zipped = zipSync(files, { level: 0 });
  const buffer = zipped.buffer.slice(
    zipped.byteOffset,
    zipped.byteOffset + zipped.byteLength,
  ) as ArrayBuffer;
  return { buffer, customGeometry };
}

/** 将 PPTX 二进制转为对 pptx-viewer 友好的预览副本（失败时原样返回）。 */
export function normalizePptxForPreview(input: ArrayBuffer): ArrayBuffer {
  return preparePptxForPreview(input).buffer;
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
