/**
 * DOCX 图片布局模型：解析 DrawingML（wp:inline / wp:anchor + wp:extent）与 VML 图片尺寸，
 * 并把真实尺寸 / 浮动定位回填到正文 mammoth 生成的 <img> 上；EMF/WMF 给出占位提示。
 */
import { attrOf } from "./docxStyleModel";

export const EMU_PER_PIXEL = 9525;

export function emuToPx(emu: number): number {
  return Math.round((emu / EMU_PER_PIXEL) * 10) / 10;
}

export function ptToPx(pt: number): number {
  return Math.round(pt * (96 / 72) * 10) / 10;
}

/** 解析 VML shape 的 style 宽高（支持 pt / px / in / cm） */
export function parseVmlShapeSize(styleAttr: string | undefined): {
  widthPx?: number;
  heightPx?: number;
} {
  if (!styleAttr) return {};
  const pick = (prop: "width" | "height"): number | undefined => {
    const re = new RegExp(
      `(?:^|;)\\s*${prop}\\s*:\\s*([\\d.]+)\\s*(pt|px|in|cm)\\b`,
      "i",
    );
    const match = re.exec(styleAttr);
    if (!match) return undefined;
    const value = Number(match[1]);
    if (!Number.isFinite(value) || value <= 0) return undefined;
    const unit = match[2]!.toLowerCase();
    if (unit === "px") return Math.round(value * 10) / 10;
    if (unit === "in") return ptToPx(value * 72);
    if (unit === "cm") return Math.round(((value * 96) / 2.54) * 10) / 10;
    return ptToPx(value);
  };
  return { widthPx: pick("width"), heightPx: pick("height") };
}

export interface DocxImageAxisPosition {
  relativeFrom?: string;
  offsetPx?: number;
  align?: string;
}

export interface DocxBodyImageStyle {
  kind: "inline" | "anchor";
  widthPx?: number;
  heightPx?: number;
  posH?: DocxImageAxisPosition;
  posV?: DocxImageAxisPosition;
  behindText?: boolean;
}

export interface DocxPageMargins {
  left: number;
  top: number;
  right: number;
  bottom: number;
}

function descendants(el: Element): Element[] {
  return Array.from(el.querySelectorAll("*"));
}

function parseAxisPosition(
  anchor: Element,
  localName: "positionH" | "positionV",
): DocxImageAxisPosition | undefined {
  const posEl = Array.from(anchor.children).find(
    (child) => child.localName === localName,
  );
  if (!posEl) return undefined;
  const relativeFrom = attrOf(posEl, "relativeFrom");
  const offsetEl = Array.from(posEl.children).find(
    (child) => child.localName === "posOffset",
  );
  if (offsetEl) {
    const raw = Number((offsetEl.textContent ?? "").trim());
    if (Number.isFinite(raw)) {
      return {
        ...(relativeFrom ? { relativeFrom } : {}),
        offsetPx: emuToPx(raw),
      };
    }
  }
  const alignEl = Array.from(posEl.children).find(
    (child) => child.localName === "align",
  );
  if (alignEl) {
    const align = (alignEl.textContent ?? "").trim();
    if (align) {
      return { ...(relativeFrom ? { relativeFrom } : {}), align };
    }
  }
  return relativeFrom ? { relativeFrom } : undefined;
}

/** 解析段落内 w:drawing / w:pict 为图片尺寸与锚点定位（非图片节点返回 null） */
export function parseDocxImageElement(
  el: Element,
): DocxBodyImageStyle | null {
  if (el.localName === "drawing") {
    const list = descendants(el);
    const blip = list.find((node) => node.localName === "blip");
    if (!blip || !attrOf(blip, "embed")) return null;
    const extent = list.find((node) => node.localName === "extent");
    const cx = extent ? Number(attrOf(extent, "cx")) : Number.NaN;
    const cy = extent ? Number(attrOf(extent, "cy")) : Number.NaN;
    const widthPx = Number.isFinite(cx) && cx > 0 ? emuToPx(cx) : undefined;
    const heightPx = Number.isFinite(cy) && cy > 0 ? emuToPx(cy) : undefined;
    const anchor = Array.from(el.children).find(
      (child) => child.localName === "anchor",
    );
    if (anchor) {
      return {
        kind: "anchor",
        ...(widthPx !== undefined ? { widthPx } : {}),
        ...(heightPx !== undefined ? { heightPx } : {}),
        ...(parseAxisPosition(anchor, "positionH")
          ? { posH: parseAxisPosition(anchor, "positionH") }
          : {}),
        ...(parseAxisPosition(anchor, "positionV")
          ? { posV: parseAxisPosition(anchor, "positionV") }
          : {}),
        ...(attrOf(anchor, "behindDoc") === "1" ||
        attrOf(anchor, "behindDoc") === "true"
          ? { behindText: true }
          : {}),
      };
    }
    return {
      kind: "inline",
      ...(widthPx !== undefined ? { widthPx } : {}),
      ...(heightPx !== undefined ? { heightPx } : {}),
    };
  }
  if (el.localName === "pict") {
    const list = descendants(el);
    const imageData = list.find((node) => node.localName === "imagedata");
    if (!imageData) return null;
    const shape = list.find((node) => node.localName === "shape");
    const size = parseVmlShapeSize(shape ? attrOf(shape, "style") : undefined);
    return {
      kind: "inline",
      ...(size.widthPx !== undefined ? { widthPx: size.widthPx } : {}),
      ...(size.heightPx !== undefined ? { heightPx: size.heightPx } : {}),
    };
  }
  return null;
}

function unsupportedImageLabel(
  src: string,
): "EMF 图片" | "WMF 图片" | null {
  const match = /^data:image\/(?:x-)?(emf|wmf)/i.exec(src);
  if (!match) return null;
  return match[1]!.toLowerCase() === "emf" ? "EMF 图片" : "WMF 图片";
}

function positionCss(
  pos: DocxImageAxisPosition | undefined,
  axis: "H" | "V",
  margins: DocxPageMargins,
): string[] {
  if (!pos) return [];
  const relative = pos.relativeFrom ?? (axis === "H" ? "page" : "page");
  const base =
    relative === "page"
      ? 0
      : axis === "H"
        ? margins.left
        : margins.top;
  if (pos.offsetPx !== undefined) {
    return [axis === "H" ? `left:${base + pos.offsetPx}px` : `top:${base + pos.offsetPx}px`];
  }
  const align = pos.align;
  if (!align) return [];
  if (axis === "H") {
    if (align === "center") return ["left:50%", "transform:translateX(-50%)"];
    if (align === "right") {
      return [relative === "page" ? "right:0" : `right:${margins.right}px`];
    }
    return [`left:${base}px`];
  }
  if (align === "center") return ["top:50%", "transform:translateY(-50%)"];
  if (align === "bottom") {
    return [relative === "page" ? "bottom:0" : `bottom:${margins.bottom}px`];
  }
  return [`top:${base}px`];
}

function appendStyle(el: Element, css: string): void {
  if (!css) return;
  const existing = el.getAttribute("style");
  el.setAttribute(
    "style",
    existing ? `${existing.replace(/;?\s*$/, ";")}${css}` : css,
  );
}

/** 把图片真实尺寸/浮动定位回填到正文 HTML，并替换 EMF/WMF 破图为占位提示 */
export function applyDocxBodyImages(
  html: string,
  images: readonly DocxBodyImageStyle[],
  margins: DocxPageMargins,
): string {
  if (!html) return html;
  let doc: Document;
  try {
    doc = new DOMParser().parseFromString(
      `<!doctype html><html><body>${html}</body></html>`,
      "text/html",
    );
  } catch {
    // @ignore-catch — DOM 解析失败时原样返回未回填 HTML
    return html;
  }
  const body = doc.body;
  if (!body) return html;
  const domImages = Array.from(body.querySelectorAll("img"));
  if (domImages.length === 0) return html;
  const count = images.length;
  for (let i = 0; i < domImages.length; i += 1) {
    const img = domImages[i]!;
    const src = img.getAttribute("src") ?? "";
    const label = unsupportedImageLabel(src);
    if (label) {
      const span = doc.createElement("span");
      span.setAttribute(
        "style",
        "display:inline-block;padding:2px 6px;border:1px dashed #9ca3af;border-radius:3px;color:#6b7280;font-size:12px",
      );
      span.textContent = `[${label}]`;
      img.replaceWith(span);
      continue;
    }
    if (i >= count) continue;
    const model = images[i]!;
    const parts: string[] = [];
    if (model.kind === "anchor") {
      parts.push("position:absolute", "display:block", "margin:0", "max-width:none");
      parts.push(`z-index:${model.behindText ? -1 : 1}`);
      const hCss = positionCss(model.posH, "H", margins);
      const vCss = positionCss(model.posV, "V", margins);
      const transforms = [...hCss, ...vCss]
        .filter((part) => part.startsWith("transform:"))
        .map((part) => part.slice("transform:".length));
      parts.push(...hCss.filter((part) => !part.startsWith("transform:")));
      parts.push(...vCss.filter((part) => !part.startsWith("transform:")));
      if (transforms.length > 0) parts.push(`transform:${transforms.join(" ")}`);
    }
    if (model.widthPx !== undefined) {
      parts.push(`width:${model.widthPx}px`);
      if (model.heightPx !== undefined) {
        parts.push(
          "height:auto",
          `aspect-ratio:${model.widthPx} / ${model.heightPx}`,
        );
      }
    } else if (model.heightPx !== undefined) {
      parts.push(`height:${model.heightPx}px`, "width:auto");
    }
    if (parts.length > 0) appendStyle(img, parts.join(";"));
  }
  return body.innerHTML;
}
