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
import {
  COLOR_NORMALIZE_PATTERN,
  normalizeColorTransforms,
  parseThemeColorScheme,
  type ThemeFonts,
  parseThemeFontScheme,
  normalizeThemeFontReferences,
  parseMasterTextStyles,
  cloneSourceIntoDoc,
  materializeListStyle,
  materializeAutoNumberBullets,
  normalizePresetDashes,
  TEXT_BODY_PATTERN,
  DEFAULT_RUN_FONT_SIZE,
  normalizeWingdingsBullets,
  dropEmptyParagraphBullets,
  TEXT_FILL_COLOR_NODES,
  normalizePresetGeometries,
  resolvePresetStylePaint,
  xmlLocalChild,
  xmlAttr,
  type PlaceholderTextStyles,
  type SlideNormalizeContext,
} from "./pptxPreviewTextNormalize";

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
