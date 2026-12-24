/**
 * 修复 pptx-viewer 对自定义几何（a:custGeom）的渲染缺失。
 *
 * pptx-viewer 解析 custGeom 时把形状类型记为 "custom"，但绘制分支没有对应路径，
 * 落入默认分支按外接矩形（rect）兜底：漏斗、梯形、斜切标签、线描图标等自由图形
 * 全部变成矩形，版面层级与视觉与 PowerPoint 明显不符。
 *
 * 这里在预览副本中读取 custGeom 的 pathLst（已烘焙分组变换后的形状坐标），
 * 在 pptx-viewer 生成的 SVG 中定位同外接框/旋转的占位 rect 并替换为真实路径，
 * 填充/描边/滤镜等表现属性沿用占位 rect（因此渐变、图案、阴影仍然生效）。
 */

const PX_PER_INCH = 96;
const EMU_PER_INCH = 914400;
const MATCH_TOLERANCE = 0.01;

export interface PptxCustomGeometryShape {
  /** 形状外接框（幻灯片坐标，px@96dpi，与 SVG viewBox 同一坐标系） */
  x: number;
  y: number;
  width: number;
  height: number;
  /** 旋转角度（度，与 pptx-viewer 的 xfrm/@rot 换算一致） */
  rotation: number;
  flipH: boolean;
  flipV: boolean;
  /** 形状局部坐标（0..width / 0..height）的 SVG 路径 */
  d: string;
}

function directChild(parent: Element, localName: string): Element | undefined {
  for (const child of Array.from(parent.children)) {
    if (child.localName === localName) return child;
  }
  return undefined;
}

function emuToPx(emu: number): number {
  return (emu / EMU_PER_INCH) * PX_PER_INCH;
}

function formatNumber(value: number): string {
  return String(Math.round(value * 100) / 100);
}

interface PathMapping {
  pathWidth: number;
  pathHeight: number;
  width: number;
  height: number;
  flipH: boolean;
  flipV: boolean;
}

function mapPoint(
  pt: Element,
  mapping: PathMapping,
): readonly [number, number] | null {
  const rawX = pt.getAttribute("x");
  const rawY = pt.getAttribute("y");
  if (rawX === null || rawY === null) return null;
  const localX = Number(rawX);
  const localY = Number(rawY);
  if (!Number.isFinite(localX) || !Number.isFinite(localY)) return null;
  let x = (localX / mapping.pathWidth) * mapping.width;
  let y = (localY / mapping.pathHeight) * mapping.height;
  if (mapping.flipH) x = mapping.width - x;
  if (mapping.flipV) y = mapping.height - y;
  return [x, y];
}

function buildPathData(
  pathEl: Element,
  width: number,
  height: number,
  flipH: boolean,
  flipV: boolean,
): string | null {
  const pathWidth = Number(pathEl.getAttribute("w"));
  const pathHeight = Number(pathEl.getAttribute("h"));
  if (
    !Number.isFinite(pathWidth) ||
    !Number.isFinite(pathHeight) ||
    pathWidth <= 0 ||
    pathHeight <= 0
  ) {
    return null;
  }
  const mapping: PathMapping = {
    pathWidth,
    pathHeight,
    width,
    height,
    flipH,
    flipV,
  };
  const commands: string[] = [];
  let currentX = 0;
  let currentY = 0;
  for (const cmd of Array.from(pathEl.children)) {
    const name = cmd.localName;
    if (name === "close") {
      commands.push("Z");
      continue;
    }
    if (name === "arcTo") {
      // 翻转会让椭圆弧的起止角与扫掠方向反向，样本中未出现，保守退回矩形占位
      if (flipH || flipV) return null;
      const wR = Number(cmd.getAttribute("wR"));
      const hR = Number(cmd.getAttribute("hR"));
      const stAng = Number(cmd.getAttribute("stAng"));
      const swAng = Number(cmd.getAttribute("swAng"));
      if (
        !Number.isFinite(wR) ||
        !Number.isFinite(hR) ||
        !Number.isFinite(stAng) ||
        !Number.isFinite(swAng)
      ) {
        return null;
      }
      const rx = (wR / pathWidth) * width;
      const ry = (hR / pathHeight) * height;
      const start = (stAng / 60000) * (Math.PI / 180);
      const sweepAngle = (swAng / 60000) * (Math.PI / 180);
      const centerX = currentX - rx * Math.cos(start);
      const centerY = currentY - ry * Math.sin(start);
      const endX = centerX + rx * Math.cos(start + sweepAngle);
      const endY = centerY + ry * Math.sin(start + sweepAngle);
      const largeArc = Math.abs(sweepAngle) > Math.PI ? 1 : 0;
      const sweep = sweepAngle > 0 ? 1 : 0;
      commands.push(
        `A ${formatNumber(rx)} ${formatNumber(ry)} 0 ${largeArc} ${sweep} ${formatNumber(endX)} ${formatNumber(endY)}`,
      );
      currentX = endX;
      currentY = endY;
      continue;
    }
    const expectedPoints =
      name === "moveTo" || name === "lnTo"
        ? 1
        : name === "quadBezTo"
          ? 2
          : name === "cubicBezTo"
            ? 3
            : 0;
    if (expectedPoints === 0) return null;
    const pts = Array.from(cmd.children).filter(
      (child) => child.localName === "pt",
    );
    if (pts.length !== expectedPoints) return null;
    const coords: string[] = [];
    for (const pt of pts) {
      const mapped = mapPoint(pt, mapping);
      if (!mapped) return null;
      currentX = mapped[0];
      currentY = mapped[1];
      coords.push(formatNumber(mapped[0]), formatNumber(mapped[1]));
    }
    const op =
      name === "moveTo"
        ? "M"
        : name === "lnTo"
          ? "L"
          : name === "quadBezTo"
            ? "Q"
            : "C";
    commands.push(`${op} ${coords.join(" ")}`);
  }
  return commands.length > 0 ? commands.join(" ") : null;
}

/** 从（已规范化分组变换的）幻灯片/版式/母版 XML 中提取 custGeom 形状列表 */
export function extractPptxCustomGeometryShapes(
  xml: string,
): PptxCustomGeometryShape[] {
  if (!/<(?:[\w-]+:)?custGeom\b/.test(xml)) return [];
  const doc = new DOMParser().parseFromString(xml, "application/xml");
  if (doc.getElementsByTagName("parsererror").length > 0) return [];
  const shapes: PptxCustomGeometryShape[] = [];
  for (const el of Array.from(doc.getElementsByTagName("*"))) {
    if (el.localName !== "sp" && el.localName !== "cxnSp") continue;
    const spPr = directChild(el, "spPr");
    if (!spPr) continue;
    const custGeom = directChild(spPr, "custGeom");
    if (!custGeom) continue;
    const xfrm = directChild(spPr, "xfrm");
    const off = xfrm ? directChild(xfrm, "off") : undefined;
    const ext = xfrm ? directChild(xfrm, "ext") : undefined;
    if (!xfrm || !off || !ext) continue;
    const xEmu = Number(off.getAttribute("x"));
    const yEmu = Number(off.getAttribute("y"));
    const cxEmu = Number(ext.getAttribute("cx"));
    const cyEmu = Number(ext.getAttribute("cy"));
    if (
      !Number.isFinite(xEmu) ||
      !Number.isFinite(yEmu) ||
      !Number.isFinite(cxEmu) ||
      !Number.isFinite(cyEmu) ||
      cxEmu <= 0 ||
      cyEmu <= 0
    ) {
      continue;
    }
    const width = emuToPx(cxEmu);
    const height = emuToPx(cyEmu);
    const rotationRaw = Number(xfrm.getAttribute("rot") ?? "0");
    const flipAttr = (name: string): boolean => {
      const value = xfrm.getAttribute(name);
      return value === "1" || value === "true";
    };
    const flipH = flipAttr("flipH");
    const flipV = flipAttr("flipV");
    const pathLst = directChild(custGeom, "pathLst");
    if (!pathLst) continue;
    const paths = Array.from(pathLst.children).filter(
      (child) => child.localName === "path",
    );
    if (paths.length === 0) continue;
    const pathParts: string[] = [];
    let valid = true;
    for (const path of paths) {
      const d = buildPathData(path, width, height, flipH, flipV);
      if (!d) {
        valid = false;
        break;
      }
      pathParts.push(d);
    }
    if (!valid) continue;
    shapes.push({
      x: emuToPx(xEmu),
      y: emuToPx(yEmu),
      width,
      height,
      rotation: Number.isFinite(rotationRaw) ? rotationRaw / 60000 : 0,
      flipH,
      flipV,
      d: pathParts.join(" "),
    });
  }
  return shapes;
}

interface ParsedTransform {
  x: number;
  y: number;
  rotation: number;
}

function parseTransform(transform: string | null): ParsedTransform | null {
  if (!transform) return null;
  const translate = /translate\(\s*(-?[\d.eE+-]+)[,\s]+(-?[\d.eE+-]+)\s*\)/.exec(
    transform,
  );
  if (!translate) return null;
  const rotate = /rotate\(\s*(-?[\d.eE+-]+)/.exec(transform);
  return {
    x: Number(translate[1]),
    y: Number(translate[2]),
    rotation: rotate ? Number(rotate[1]) : 0,
  };
}

const COPIED_PAINT_ATTRIBUTES = [
  "fill",
  "fill-opacity",
  "stroke",
  "stroke-width",
  "stroke-opacity",
  "stroke-dasharray",
  "stroke-linecap",
  "stroke-linejoin",
  "filter",
  "marker-start",
  "marker-end",
  "opacity",
  "clip-path",
];

function matchesShape(
  group: Element,
  shape: PptxCustomGeometryShape,
): Element | null {
  const rect = group.firstElementChild;
  if (!rect || rect.localName !== "rect") return null;
  const transform = parseTransform(group.getAttribute("transform"));
  if (!transform) return null;
  if (
    Math.abs(transform.x - shape.x) > MATCH_TOLERANCE ||
    Math.abs(transform.y - shape.y) > MATCH_TOLERANCE ||
    Math.abs(transform.rotation - shape.rotation) > MATCH_TOLERANCE
  ) {
    return null;
  }
  const width = Number(rect.getAttribute("width"));
  const height = Number(rect.getAttribute("height"));
  if (
    Math.abs(width - shape.width) > MATCH_TOLERANCE ||
    Math.abs(height - shape.height) > MATCH_TOLERANCE
  ) {
    return null;
  }
  return rect;
}

/** 将 pptx-viewer 生成的 custGeom 占位矩形替换为真实路径；返回是否发生替换 */
export function applyPptxCustomGeometry(
  rootSvg: Element,
  shapes: readonly PptxCustomGeometryShape[] | undefined,
): boolean {
  if (!shapes || shapes.length === 0) return false;
  const groups = Array.from(
    rootSvg.querySelectorAll("g[data-layer] > g"),
  );
  const used = new Set<Element>();
  let changed = false;
  for (const shape of shapes) {
    for (const group of groups) {
      if (used.has(group)) continue;
      const rect = matchesShape(group, shape);
      if (!rect) continue;
      const path = rootSvg.ownerDocument.createElementNS(
        rect.namespaceURI ?? rootSvg.namespaceURI ?? "",
        "path",
      );
      path.setAttribute("d", shape.d);
      for (const name of COPIED_PAINT_ATTRIBUTES) {
        const value = rect.getAttribute(name);
        if (value !== null) path.setAttribute(name, value);
      }
      rect.replaceWith(path);
      used.add(group);
      changed = true;
      break;
    }
  }
  return changed;
}
