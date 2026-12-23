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

/** 展开幻灯片/版式/母版中的分组、烘焙坐标变换并规范化竖排文本，返回更新后的 XML */
function normalizeSlideShapeXml(xml: string): string {
  const unwrapped = unwrapAlternateContent(xml);
  const hasGroups = /<(?:[\w-]+:)?grpSp\b/.test(unwrapped);
  const hasVerticalText = VERTICAL_BODY_PATTERN.test(unwrapped);
  const hasAutofitReduction = NORM_AUTOFIT_REDUCTION_PATTERN.test(unwrapped);
  if (!hasGroups && !hasVerticalText && !hasAutofitReduction) return unwrapped;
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
    if (
      hasAutofitReduction &&
      normalizeNormAutofitLineSpacing(doc)
    ) {
      changed = true;
    }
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
      }
      if (updated !== text) {
        files[name] = strToU8(updated);
        changed = true;
      }
    } else if (
      /^ppt\/(?:slides|slideLayouts|slideMasters)\/[^/]+\.xml$/i.test(name)
    ) {
      const text = strFromU8(files[name]!);
      const updated = normalizeSlideShapeXml(text);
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
