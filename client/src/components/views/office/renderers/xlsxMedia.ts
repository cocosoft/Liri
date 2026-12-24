/**
 * Excel 内嵌图片与图表解析：读取 drawing 锚点与关系、xl/media 图片、xl/charts 常用图表缓存，
 * 输出可序列化模型；常用图表（柱/条/线/饼/散点）生成轻量 SVG，复杂类型标记为降级占位。
 */
import { strFromU8, unzipSync } from "fflate";
import { parseSheetTargets } from "./xlsxStyles";

const EMU_PER_PX = 9525;

export type XlsxChartKind =
  | "bar"
  | "column"
  | "line"
  | "pie"
  | "doughnut"
  | "scatter";

export interface XlsxFloatingAnchor {
  /** 起始锚点单元格（工作表 0-based 绝对行列）与单元格内偏移（px） */
  fromRow: number;
  fromCol: number;
  fromRowOffsetPx: number;
  fromColOffsetPx: number;
  /** twoCellAnchor 的结束锚点（存在时由渲染层按行列尺寸计算拉伸尺寸） */
  toRow?: number;
  toCol?: number;
  toRowOffsetPx?: number;
  toColOffsetPx?: number;
  /** 显式像素宽高（来自 ext，EMU/9525） */
  width: number;
  height: number;
  /** absoluteAnchor 相对工作表原点的像素位置 */
  absoluteXPx?: number;
  absoluteYPx?: number;
}

export interface XlsxSheetImage extends XlsxFloatingAnchor {
  /** data URI（png/jpeg/gif/webp/bmp/svg/ico） */
  src?: string;
  /** 不支持直接显示的格式（emf/wmf 等），渲染为占位片 */
  unsupportedFormat?: string;
  title?: string;
  /** 旋转角度（度） */
  rotation?: number;
}

export interface XlsxChartSeries {
  name: string;
  categories: string[];
  values: Array<number | null>;
  /** 散点图 X 值（与 values 一一对应） */
  xs?: Array<number | null>;
  color?: string;
}

export interface XlsxSheetChart extends XlsxFloatingAnchor {
  kind?: XlsxChartKind;
  /** 不支持的复杂图表类型（radarChart / combo 等），渲染为占位卡片 */
  unsupportedKind?: string;
  /** 柱形/条形图堆积方式（standard 缺省为簇状） */
  stacking?: "stacked" | "percentStacked";
  title?: string;
  series: XlsxChartSeries[];
  showLegend?: boolean;
  /** 旋转角度（度） */
  rotation?: number;
}

export interface XlsxSheetShape extends XlsxFloatingAnchor {
  /** OOXML 预设形状（prst）或 custom */
  geometry: string;
  /** 自定义几何/复杂形状无法准确呈现时置位 */
  unsupported?: boolean;
  fill?: string;
  /** 渐变填充（CSS linear-gradient，来自 a:gradFill） */
  fillGradient?: string;
  line?: string;
  lineWidth?: number;
  text?: string;
  textColor?: string;
  fontSize?: number;
  bold?: boolean;
  italic?: boolean;
  align?: "left" | "center" | "right";
  verticalAlign?: "top" | "middle" | "bottom";
  /** 旋转角度（度） */
  rotation?: number;
  /** 连接线端点翻转 */
  flipH?: boolean;
  flipV?: boolean;
  /** 连接线箭头端点 */
  startArrow?: boolean;
  endArrow?: boolean;
}

export interface XlsxSheetMedia {
  images: XlsxSheetImage[];
  charts: XlsxSheetChart[];
  shapes: XlsxSheetShape[];
}

const SCHEME_COLORS: Record<string, string> = {
  tx1: "#000000",
  dk1: "#000000",
  bg1: "#FFFFFF",
  lt1: "#FFFFFF",
  tx2: "#44546A",
  dk2: "#44546A",
  bg2: "#E7E6E6",
  lt2: "#E7E6E6",
  accent1: "#4472C4",
  accent2: "#ED7D31",
  accent3: "#A5A5A5",
  accent4: "#FFC000",
  accent5: "#5B9BD5",
  accent6: "#70AD47",
};

const IMAGE_MIME: Record<string, string> = {
  png: "image/png",
  jpg: "image/jpeg",
  jpeg: "image/jpeg",
  gif: "image/gif",
  webp: "image/webp",
  bmp: "image/bmp",
  svg: "image/svg+xml",
  ico: "image/x-icon",
};

const SUPPORTED_CHART_TYPES: Record<string, XlsxChartKind> = {
  barChart: "column",
  lineChart: "line",
  pieChart: "pie",
  doughnutChart: "doughnut",
  scatterChart: "scatter",
};

interface RelInfo {
  target: string;
  type: string;
}

interface RawAnchor {
  anchor: XlsxFloatingAnchor;
  picXml?: string;
  graphicFrameXml?: string;
  shapeXml?: string;
  connectorXml?: string;
}

function roundPx(value: number): number {
  return Math.round(value * 100) / 100;
}

function readXmlAttr(tag: string, name: string): string | undefined {
  const escaped = name.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
  const match = new RegExp(`(?:^|\\s)${escaped}="([^"]*)"`).exec(tag);
  return match?.[1];
}

function decodeXml(text: string): string {
  return text
    .replace(/&lt;/g, "<")
    .replace(/&gt;/g, ">")
    .replace(/&quot;/g, '"')
    .replace(/&apos;/g, "'")
    .replace(/&amp;/g, "&");
}

function bytesToBase64(bytes: Uint8Array): string {
  let binary = "";
  const chunk = 0x2000;
  for (let i = 0; i < bytes.length; i += chunk) {
    binary += String.fromCharCode(...bytes.subarray(i, i + chunk));
  }
  return btoa(binary);
}

function parseRelationshipMap(xml: string | undefined): Map<string, RelInfo> {
  const map = new Map<string, RelInfo>();
  if (!xml) return map;
  for (const match of xml.matchAll(/<Relationship\b[^>]*>/g)) {
    const id = readXmlAttr(match[0], "Id");
    const target = readXmlAttr(match[0], "Target");
    if (!id || !target) continue;
    map.set(id, {
      target,
      type: readXmlAttr(match[0], "Type") ?? "",
    });
  }
  return map;
}

function resolveZipPath(baseDir: string, target: string): string {
  const clean = target.replace(/\\/g, "/");
  if (clean.startsWith("/")) return clean.replace(/^\/+/, "").toLowerCase();
  const parts = baseDir.split("/").filter(Boolean);
  for (const seg of clean.split("/")) {
    if (!seg || seg === ".") continue;
    if (seg === "..") parts.pop();
    else parts.push(seg);
  }
  return parts.join("/").toLowerCase();
}

function readChildNumber(xml: string, child: string): number | undefined {
  const match = new RegExp(
    `<(?:[\\w-]+:)?${child}\\b[^>]*>\\s*(-?\\d+(?:\\.\\d+)?)\\s*<`,
  ).exec(xml);
  if (!match) return undefined;
  const value = Number(match[1]);
  return Number.isFinite(value) ? value : undefined;
}

function parseAnchorPoint(
  xml: string,
  name: "from" | "to",
): {
  row: number;
  col: number;
  rowOffPx: number;
  colOffPx: number;
} | null {
  const block = new RegExp(
    `<(?:[\\w-]+:)?${name}\\b[^>]*>([\\s\\S]*?)<\\/(?:[\\w-]+:)?${name}>`,
  ).exec(xml)?.[1];
  if (!block) return null;
  const col = readChildNumber(block, "col") ?? 0;
  const row = readChildNumber(block, "row") ?? 0;
  const colOff = readChildNumber(block, "colOff") ?? 0;
  const rowOff = readChildNumber(block, "rowOff") ?? 0;
  return {
    row: Math.max(0, Math.round(row)),
    col: Math.max(0, Math.round(col)),
    rowOffPx: roundPx(rowOff / EMU_PER_PX),
    colOffPx: roundPx(colOff / EMU_PER_PX),
  };
}

function parseExtPx(xml: string): { width: number; height: number } | null {
  for (const match of xml.matchAll(/<(?:[\w-]+:)?ext\b[^>]*>/g)) {
    const cx = readXmlAttr(match[0], "cx");
    const cy = readXmlAttr(match[0], "cy");
    if (cx === undefined || cy === undefined) continue;
    const w = Number(cx);
    const h = Number(cy);
    if (!Number.isFinite(w) || !Number.isFinite(h)) continue;
    return {
      width: Math.max(0, roundPx(w / EMU_PER_PX)),
      height: Math.max(0, roundPx(h / EMU_PER_PX)),
    };
  }
  return null;
}

function parsePosPx(xml: string): { x: number; y: number } | null {
  const tag = /<(?:[\w-]+:)?pos\b[^>]*>/.exec(xml)?.[0];
  if (!tag) return null;
  const x = Number(readXmlAttr(tag, "x"));
  const y = Number(readXmlAttr(tag, "y"));
  if (!Number.isFinite(x) || !Number.isFinite(y)) return null;
  return { x: roundPx(x / EMU_PER_PX), y: roundPx(y / EMU_PER_PX) };
}

function parseDrawingAnchors(xml: string): RawAnchor[] {
  const anchors: RawAnchor[] = [];
  const re =
    /<(?:[\w-]+:)?(twoCellAnchor|oneCellAnchor|absoluteAnchor)\b[^>]*>([\s\S]*?)<\/(?:[\w-]+:)?\1>/g;
  let match: RegExpExecArray | null;
  while ((match = re.exec(xml)) !== null) {
    const kind = match[1]!;
    const body = match[2] ?? "";
    const from = parseAnchorPoint(body, "from");
    const to = parseAnchorPoint(body, "to");
    const ext = parseExtPx(body);
    const pos = parsePosPx(body);
    const anchor: XlsxFloatingAnchor = {
      fromRow: from?.row ?? 0,
      fromCol: from?.col ?? 0,
      fromRowOffsetPx: from?.rowOffPx ?? 0,
      fromColOffsetPx: from?.colOffPx ?? 0,
      ...(to
        ? {
            toRow: to.row,
            toCol: to.col,
            toRowOffsetPx: to.rowOffPx,
            toColOffsetPx: to.colOffPx,
          }
        : {}),
      width: ext?.width ?? 0,
      height: ext?.height ?? 0,
      ...(kind === "absoluteAnchor" && pos
        ? { absoluteXPx: pos.x, absoluteYPx: pos.y }
        : {}),
    };
    const picXml = /<(?:[\w-]+:)?pic\b[^>]*>([\s\S]*?)<\/(?:[\w-]+:)?pic>/.exec(
      body,
    )?.[1];
    const graphicFrameXml =
      /<(?:[\w-]+:)?graphicFrame\b[^>]*>([\s\S]*?)<\/(?:[\w-]+:)?graphicFrame>/.exec(
        body,
      )?.[1];
    const withoutGroups = body.replace(
      /<(?:[\w-]+:)?grpSp\b[^>]*>[\s\S]*?<\/(?:[\w-]+:)?grpSp>/g,
      "",
    );
    const shapeXml =
      /<(?:[\w-]+:)?sp\b[^>]*>([\s\S]*?)<\/(?:[\w-]+:)?sp>/.exec(
        withoutGroups,
      )?.[1];
    const connectorXml =
      /<(?:[\w-]+:)?cxnSp\b[^>]*>([\s\S]*?)<\/(?:[\w-]+:)?cxnSp>/.exec(
        withoutGroups,
      )?.[1];
    anchors.push({ anchor, picXml, graphicFrameXml, shapeXml, connectorXml });
  }
  return anchors;
}

function parseRotationDeg(xml: string | undefined): number | undefined {
  const tag = /<(?:[\w-]+:)?xfrm\b[^>]*>/.exec(xml ?? "")?.[0];
  if (!tag) return undefined;
  const raw = Number(readXmlAttr(tag, "rot"));
  if (!Number.isFinite(raw) || raw === 0) return undefined;
  return Math.round((raw / 60000) * 100) / 100;
}

function parsePicture(
  picXml: string,
  anchor: XlsxFloatingAnchor,
  rels: Map<string, RelInfo>,
  drawingDir: string,
  getFile: (path: string) => Uint8Array | undefined,
): XlsxSheetImage | null {
  const blipTag = /<(?:[\w-]+:)?blip\b[^>]*>/.exec(picXml)?.[0];
  if (!blipTag) return null;
  const embed =
    readXmlAttr(blipTag, "r:embed") ?? readXmlAttr(blipTag, "embed");
  if (!embed) return null;
  const rel = rels.get(embed);
  if (!rel) return null;
  const mediaPath = resolveZipPath(drawingDir, rel.target);
  const ext = (mediaPath.split(".").pop() ?? "").toLowerCase();
  const cnTag = /<(?:[\w-]+:)?cNvPr\b[^>]*>/.exec(picXml)?.[0];
  const rawTitle = cnTag
    ? (readXmlAttr(cnTag, "descr") ?? readXmlAttr(cnTag, "name"))
    : undefined;
  const title = rawTitle ? decodeXml(rawTitle) : undefined;
  const mime = IMAGE_MIME[ext];
  const mediaBytes = getFile(mediaPath);
  const rotation = parseRotationDeg(picXml);
  if (mime && mediaBytes && mediaBytes.length > 0) {
    return {
      ...anchor,
      src: `data:${mime};base64,${bytesToBase64(mediaBytes)}`,
      ...(title ? { title } : {}),
      ...(rotation !== undefined ? { rotation } : {}),
    };
  }
  return {
    ...anchor,
    unsupportedFormat: ext || "bin",
    ...(title ? { title } : {}),
    ...(rotation !== undefined ? { rotation } : {}),
  };
}

interface ParsedChart {
  kind?: XlsxChartKind;
  unsupportedKind?: string;
  title?: string;
  series: XlsxChartSeries[];
  showLegend: boolean;
}

function parseChartTitle(xml: string): string | undefined {
  if (/<(?:[\w-]+:)?autoTitleDeleted\b[^>]*\bval="(?:1|true)"/.test(xml)) {
    return undefined;
  }
  const chartBody =
    /<(?:[\w-]+:)?chart\b[^>]*>([\s\S]*?)<\/(?:[\w-]+:)?chart>/.exec(
      xml,
    )?.[1];
  if (!chartBody) return undefined;
  const plotIndex = chartBody.search(/<(?:[\w-]+:)?plotArea\b/);
  const head = plotIndex >= 0 ? chartBody.slice(0, plotIndex) : chartBody;
  const titleBlock =
    /<(?:[\w-]+:)?title\b[^>]*>([\s\S]*?)<\/(?:[\w-]+:)?title>/.exec(
      head,
    )?.[1];
  if (!titleBlock) return undefined;
  const texts: string[] = [];
  for (const match of titleBlock.matchAll(
    /<(?:[\w-]+:)?t\b[^>]*>([\s\S]*?)<\/(?:[\w-]+:)?t>/g,
  )) {
    texts.push(decodeXml(match[1] ?? ""));
  }
  const title = texts.join("").trim();
  return title || undefined;
}

function parsePointValues(block: string | undefined): Array<string | null> {
  if (!block) return [];
  const points = new Map<number, string>();
  let maxIdx = -1;
  const ptRe =
    /<(?:[\w-]+:)?pt\b[^>]*\bidx="(\d+)"[^>]*>([\s\S]*?)<\/(?:[\w-]+:)?pt>/g;
  let match: RegExpExecArray | null;
  while ((match = ptRe.exec(block)) !== null) {
    const idx = Number(match[1]);
    if (!Number.isInteger(idx) || idx < 0) continue;
    const value =
      /<(?:[\w-]+:)?v\b[^>]*>([\s\S]*?)<\/(?:[\w-]+:)?v>/.exec(
        match[2] ?? "",
      )?.[1] ?? "";
    points.set(idx, decodeXml(value).trim());
    if (idx > maxIdx) maxIdx = idx;
  }
  const ptCountTag = /<(?:[\w-]+:)?ptCount\b[^>]*>/.exec(block)?.[0];
  const ptCount = ptCountTag ? Number(readXmlAttr(ptCountTag, "val")) : NaN;
  const count = Math.max(
    maxIdx + 1,
    Number.isFinite(ptCount) && ptCount > 0 ? ptCount : 0,
  );
  const values: Array<string | null> = [];
  for (let i = 0; i < count; i += 1) {
    values.push(points.has(i) ? points.get(i)! : null);
  }
  return values;
}

function parseNumericValues(block: string | undefined): Array<number | null> {
  return parsePointValues(block).map((raw) => {
    if (raw === null || raw === "") return null;
    const value = Number(raw);
    return Number.isFinite(value) ? value : null;
  });
}

function parseChartXml(xml: string): ParsedChart {
  const title = parseChartTitle(xml);
  const showLegend = /<(?:[\w-]+:)?legend\b/.test(xml);
  const plotArea =
    /<(?:[\w-]+:)?plotArea\b[^>]*>([\s\S]*?)<\/(?:[\w-]+:)?plotArea>/.exec(
      xml,
    )?.[1];
  if (!plotArea) {
    return {
      unsupportedKind: "unsupported",
      ...(title ? { title } : {}),
      series: [],
      showLegend,
    };
  }
  const types: string[] = [];
  const typeRe = /<(?:[\w-]+:)?([A-Za-z][\w]*Chart)\b/g;
  let typeMatch: RegExpExecArray | null;
  while ((typeMatch = typeRe.exec(plotArea)) !== null) {
    const name = typeMatch[1]!;
    if (!types.includes(name)) types.push(name);
  }
  if (types.length === 0) {
    return {
      unsupportedKind: "unsupported",
      ...(title ? { title } : {}),
      series: [],
      showLegend,
    };
  }
  if (types.length > 1) {
    return {
      unsupportedKind: "combo",
      ...(title ? { title } : {}),
      series: [],
      showLegend,
    };
  }
  const primary = types[0]!;
  let kind = SUPPORTED_CHART_TYPES[primary];
  if (!kind) {
    return {
      unsupportedKind: primary,
      ...(title ? { title } : {}),
      series: [],
      showLegend,
    };
  }
  const block =
    new RegExp(
      `<(?:[\\w-]+:)?${primary}\\b[^>]*>([\\s\\S]*?)<\\/(?:[\\w-]+:)?${primary}>`,
    ).exec(plotArea)?.[1] ?? "";
  if (primary === "barChart") {
    const barDirTag = /<(?:[\w-]+:)?barDir\b[^>]*>/.exec(block)?.[0];
    const barDir = barDirTag ? readXmlAttr(barDirTag, "val") : undefined;
    kind = barDir === "bar" ? "bar" : "column";
  }
  let stacking: "stacked" | "percentStacked" | undefined;
  if (primary === "barChart" || primary === "lineChart") {
    const groupingTag = /<(?:[\w-]+:)?grouping\b[^>]*>/.exec(block)?.[0];
    const grouping = groupingTag ? readXmlAttr(groupingTag, "val") : undefined;
    if (grouping === "stacked") stacking = "stacked";
    else if (grouping === "percentStacked") stacking = "percentStacked";
  }
  const series: XlsxChartSeries[] = [];
  const serRe =
    /<(?:[\w-]+:)?ser\b[^>]*>([\s\S]*?)<\/(?:[\w-]+:)?ser>/g;
  let serMatch: RegExpExecArray | null;
  let seriesIndex = 0;
  while ((serMatch = serRe.exec(block)) !== null) {
    const serXml = serMatch[1] ?? "";
    let name = "";
    const txBlock =
      /<(?:[\w-]+:)?tx\b[^>]*>([\s\S]*?)<\/(?:[\w-]+:)?tx>/.exec(
        serXml,
      )?.[1];
    if (txBlock) {
      const vMatch = /<(?:[\w-]+:)?v\b[^>]*>([\s\S]*?)<\/(?:[\w-]+:)?v>/.exec(
        txBlock,
      );
      if (vMatch) {
        name = decodeXml(vMatch[1] ?? "").trim();
      } else {
        const texts: string[] = [];
        for (const m of txBlock.matchAll(
          /<(?:[\w-]+:)?t\b[^>]*>([\s\S]*?)<\/(?:[\w-]+:)?t>/g,
        )) {
          texts.push(decodeXml(m[1] ?? ""));
        }
        name = texts.join("").trim();
      }
    }
    if (!name) name = `Series ${seriesIndex + 1}`;
    let color: string | undefined;
    const spPr =
      /<(?:[\w-]+:)?spPr\b[^>]*>([\s\S]*?)<\/(?:[\w-]+:)?spPr>/.exec(
        serXml,
      )?.[1];
    if (spPr) {
      const srgb =
        /<(?:[\w-]+:)?srgbClr\b[^>]*\bval="([0-9A-Fa-f]{6})"/.exec(
          spPr,
        )?.[1];
      if (srgb) color = `#${srgb.toUpperCase()}`;
    }
    if (primary === "scatterChart") {
      const xBlock =
        /<(?:[\w-]+:)?xVal\b[^>]*>([\s\S]*?)<\/(?:[\w-]+:)?xVal>/.exec(
          serXml,
        )?.[1];
      const yBlock =
        /<(?:[\w-]+:)?yVal\b[^>]*>([\s\S]*?)<\/(?:[\w-]+:)?yVal>/.exec(
          serXml,
        )?.[1];
      const xs = parseNumericValues(xBlock);
      const values = parseNumericValues(yBlock);
      const count = Math.max(xs.length, values.length);
      while (xs.length < count) xs.push(null);
      while (values.length < count) values.push(null);
      series.push({
        name,
        categories: [],
        values,
        xs,
        ...(color ? { color } : {}),
      });
    } else {
      const catBlock =
        /<(?:[\w-]+:)?cat\b[^>]*>([\s\S]*?)<\/(?:[\w-]+:)?cat>/.exec(
          serXml,
        )?.[1];
      const valBlock =
        /<(?:[\w-]+:)?val\b[^>]*>([\s\S]*?)<\/(?:[\w-]+:)?val>/.exec(
          serXml,
        )?.[1];
      const categories = parsePointValues(catBlock).map((raw) => raw ?? "");
      const values = parseNumericValues(valBlock);
      const count = Math.max(categories.length, values.length);
      while (categories.length < count) categories.push("");
      while (values.length < count) values.push(null);
      series.push({
        name,
        categories,
        values,
        ...(color ? { color } : {}),
      });
    }
    seriesIndex += 1;
  }
  return {
    kind,
    ...(stacking ? { stacking } : {}),
    ...(title ? { title } : {}),
    series,
    showLegend,
  };
}

function parseChartFrame(
  frameXml: string,
  anchor: XlsxFloatingAnchor,
  rels: Map<string, RelInfo>,
  drawingDir: string,
  getFile: (path: string) => Uint8Array | undefined,
): XlsxSheetChart | null {
  const chartTag = /<(?:[\w-]+:)?chart\b[^>]*>/.exec(frameXml)?.[0];
  if (!chartTag) return null;
  const rid = readXmlAttr(chartTag, "r:id") ?? readXmlAttr(chartTag, "id");
  if (!rid) return null;
  const rel = rels.get(rid);
  if (!rel) return null;
  const chartPath = resolveZipPath(drawingDir, rel.target);
  const chartBytes = getFile(chartPath);
  if (!chartBytes) return null;
  const parsed = parseChartXml(strFromU8(chartBytes));
  const rotation = parseRotationDeg(frameXml);
  return {
    ...anchor,
    ...parsed,
    ...(rotation !== undefined ? { rotation } : {}),
  };
}

function colorInBlock(block: string): string | undefined {
  const srgb =
    /<(?:[\w-]+:)?srgbClr\b[^>]*\bval="([0-9A-Fa-f]{6})"/.exec(block)?.[1];
  if (srgb) return `#${srgb.toUpperCase()}`;
  const scheme =
    /<(?:[\w-]+:)?schemeClr\b[^>]*\bval="([^"]+)"/.exec(block)?.[1];
  return scheme ? SCHEME_COLORS[scheme.toLowerCase()] : undefined;
}

function extractSolidFillColor(xml: string | undefined): string | undefined {
  if (!xml) return undefined;
  const solid =
    /<(?:[\w-]+:)?solidFill\b[^>]*>([\s\S]*?)<\/(?:[\w-]+:)?solidFill>/.exec(
      xml,
    )?.[1];
  return solid ? colorInBlock(solid) : undefined;
}

function extractGradientFill(xml: string | undefined): string | undefined {
  if (!xml) return undefined;
  const grad =
    /<(?:[\w-]+:)?gradFill\b[^>]*>([\s\S]*?)<\/(?:[\w-]+:)?gradFill>/.exec(
      xml,
    )?.[1];
  if (!grad) return undefined;
  const stops: string[] = [];
  for (const match of grad.matchAll(
    /<(?:[\w-]+:)?gs\b[^>]*>([\s\S]*?)<\/(?:[\w-]+:)?gs>/g,
  )) {
    const color = colorInBlock(match[1] ?? "");
    if (color) stops.push(color);
  }
  if (stops.length < 2) return undefined;
  const linTag = /<(?:[\w-]+:)?lin\b[^>]*>/.exec(grad)?.[0];
  const angleRaw = linTag ? Number(readXmlAttr(linTag, "ang")) : NaN;
  const cssAngle = Number.isFinite(angleRaw)
    ? ((angleRaw / 60000 + 90) % 360 + 360) % 360
    : 90;
  return `linear-gradient(${Math.round(cssAngle)}deg, ${stops.join(", ")})`;
}

function parseShape(
  shapeXml: string,
  anchor: XlsxFloatingAnchor,
): XlsxSheetShape | null {
  const spPr =
    /<(?:[\w-]+:)?spPr\b[^>]*>([\s\S]*?)<\/(?:[\w-]+:)?spPr>/.exec(
      shapeXml,
    )?.[1] ?? shapeXml;
  const prstTag = /<(?:[\w-]+:)?prstGeom\b[^>]*>/.exec(spPr)?.[0];
  const prst = prstTag ? readXmlAttr(prstTag, "prst") : undefined;
  const custom = /<(?:[\w-]+:)?custGeom\b/.test(spPr);
  const geometry = custom ? "custom" : (prst ?? "rect");
  const lineTag = /<(?:[\w-]+:)?ln\b[^>]*>/.exec(spPr)?.[0];
  const lineMatch =
    /<(?:[\w-]+:)?ln\b[^>]*>([\s\S]*?)<\/(?:[\w-]+:)?ln>/.exec(spPr);
  const lineBlock = lineMatch?.[0] ?? lineTag ?? "";
  const fillSource = lineBlock ? spPr.replace(lineBlock, "") : spPr;
  const fillGradient = extractGradientFill(fillSource);
  const fill = fillGradient
    ? undefined
    : extractSolidFillColor(fillSource);
  const line = extractSolidFillColor(lineMatch?.[1]);
  const lineWidthRaw = lineTag ? Number(readXmlAttr(lineTag, "w")) : NaN;
  const lineWidth =
    Number.isFinite(lineWidthRaw) && lineWidthRaw > 0
      ? roundPx(lineWidthRaw / EMU_PER_PX)
      : undefined;
  const xfrmTag = /<(?:[\w-]+:)?xfrm\b[^>]*>/.exec(spPr)?.[0];
  const rotationRaw = xfrmTag ? Number(readXmlAttr(xfrmTag, "rot")) : NaN;
  const rotation =
    Number.isFinite(rotationRaw) && Math.abs(rotationRaw) > 0
      ? Math.round((rotationRaw / 60000) * 100) / 100
      : undefined;

  const txBody =
    /<(?:[\w-]+:)?txBody\b[^>]*>([\s\S]*?)<\/(?:[\w-]+:)?txBody>/.exec(
      shapeXml,
    )?.[1] ?? "";
  const paragraphs: string[] = [];
  if (txBody) {
    for (const p of txBody.matchAll(
      /<(?:[\w-]+:)?p\b[^>]*>([\s\S]*?)<\/(?:[\w-]+:)?p>/g,
    )) {
      const line = Array.from(
        (p[1] ?? "").matchAll(
          /<(?:[\w-]+:)?t\b[^>]*>([\s\S]*?)<\/(?:[\w-]+:)?t>/g,
        ),
      )
        .map((match) => decodeXml(match[1] ?? ""))
        .join("");
      if (line.trim().length > 0) paragraphs.push(line);
    }
  }
  const text = paragraphs.join("\n");
  if (!text && !fill && !fillGradient && !line && !custom) return null;

  let fontSize: number | undefined;
  if (txBody) {
    const szMatch = /\bsz="(\d+)"/.exec(txBody);
    if (szMatch) {
      const pt = Number(szMatch[1]) / 100;
      if (Number.isFinite(pt) && pt > 0) {
        fontSize = Math.round(pt * (96 / 72) * 100) / 100;
      }
    }
  }
  const textColor = extractSolidFillColor(txBody);
  const bold =
    /<(?:[\w-]+:)?(?:rPr|defRPr)\b[^>]*\bb="(?:1|true)"/i.test(txBody);
  const italic =
    /<(?:[\w-]+:)?(?:rPr|defRPr)\b[^>]*\bi="(?:1|true)"/i.test(txBody);
  const alignRaw = /<(?:[\w-]+:)?pPr\b[^>]*\balgn="([^"]+)"/.exec(
    txBody,
  )?.[1];
  const align =
    alignRaw === "ctr"
      ? "center"
      : alignRaw === "r"
        ? "right"
        : alignRaw === "l"
          ? "left"
          : undefined;
  const verticalRaw = /<(?:[\w-]+:)?bodyPr\b[^>]*\banchor="([^"]+)"/.exec(
    txBody,
  )?.[1];
  const verticalAlign =
    verticalRaw === "ctr"
      ? "middle"
      : verticalRaw === "b"
        ? "bottom"
        : verticalRaw === "t"
          ? "top"
          : undefined;

  return {
    ...anchor,
    geometry,
    ...(custom ? { unsupported: true } : {}),
    ...(fill ? { fill } : {}),
    ...(fillGradient ? { fillGradient } : {}),
    ...(line ? { line } : {}),
    ...(lineWidth !== undefined ? { lineWidth } : {}),
    ...(text ? { text } : {}),
    ...(textColor ? { textColor } : {}),
    ...(fontSize !== undefined ? { fontSize } : {}),
    ...(bold ? { bold: true } : {}),
    ...(italic ? { italic: true } : {}),
    ...(align ? { align } : {}),
    ...(verticalAlign ? { verticalAlign } : {}),
    ...(rotation !== undefined ? { rotation } : {}),
  };
}

function parseConnector(
  connectorXml: string,
  anchor: XlsxFloatingAnchor,
): XlsxSheetShape | null {
  const spPr =
    /<(?:[\w-]+:)?spPr\b[^>]*>([\s\S]*?)<\/(?:[\w-]+:)?spPr>/.exec(
      connectorXml,
    )?.[1] ?? connectorXml;
  const prstTag = /<(?:[\w-]+:)?prstGeom\b[^>]*>/.exec(spPr)?.[0];
  const prst = prstTag ? readXmlAttr(prstTag, "prst") : undefined;
  const straight = !prst || prst === "line" || prst === "straightConnector1";
  const lineTag = /<(?:[\w-]+:)?ln\b[^>]*>/.exec(spPr)?.[0];
  const lineMatch =
    /<(?:[\w-]+:)?ln\b[^>]*>([\s\S]*?)<\/(?:[\w-]+:)?ln>/.exec(spPr);
  const lineBlock = lineMatch?.[1] ?? "";
  const color = extractSolidFillColor(lineBlock);
  const widthRaw = lineTag ? Number(readXmlAttr(lineTag, "w")) : NaN;
  const lineWidth =
    Number.isFinite(widthRaw) && widthRaw > 0
      ? roundPx(widthRaw / EMU_PER_PX)
      : undefined;
  const startArrow = /<(?:[\w-]+:)?headEnd\b[^>]*\btype="(?!none)/i.test(
    lineBlock,
  );
  const endArrow = /<(?:[\w-]+:)?tailEnd\b[^>]*\btype="(?!none)/i.test(
    lineBlock,
  );
  const xfrmTag = /<(?:[\w-]+:)?xfrm\b[^>]*>/.exec(spPr)?.[0];
  const rotRaw = xfrmTag ? Number(readXmlAttr(xfrmTag, "rot")) : NaN;
  const rotation =
    Number.isFinite(rotRaw) && Math.abs(rotRaw) > 0
      ? Math.round((rotRaw / 60000) * 100) / 100
      : undefined;
  const flipH = xfrmTag
    ? readXmlAttr(xfrmTag, "flipH") === "1" ||
      readXmlAttr(xfrmTag, "flipH") === "true"
    : false;
  const flipV = xfrmTag
    ? readXmlAttr(xfrmTag, "flipV") === "1" ||
      readXmlAttr(xfrmTag, "flipV") === "true"
    : false;
  return {
    ...anchor,
    geometry: "line",
    line: color ?? "#111827",
    ...(lineWidth !== undefined ? { lineWidth } : {}),
    ...(rotation !== undefined ? { rotation } : {}),
    ...(flipH ? { flipH: true } : {}),
    ...(flipV ? { flipV: true } : {}),
    ...(startArrow ? { startArrow: true } : {}),
    ...(endArrow ? { endArrow: true } : {}),
    ...(straight ? {} : { unsupported: true }),
  };
}

/** 解析各工作表的浮动图片、图表与形状（含锚点位置与图表缓存数据） */
export function extractXlsxSheetMedia(
  data: ArrayBuffer | Uint8Array,
): Map<string, XlsxSheetMedia> {
  const result = new Map<string, XlsxSheetMedia>();
  try {
    const bytes = data instanceof Uint8Array ? data : new Uint8Array(data);
    const extracted = unzipSync(bytes, {
      filter: (file) => {
        const name = file.name.toLowerCase();
        return (
          name === "xl/workbook.xml" ||
          name === "xl/_rels/workbook.xml.rels" ||
          /^xl\/worksheets\/sheet\d+\.xml$/.test(name) ||
          /^xl\/worksheets\/_rels\/sheet\d+\.xml\.rels$/.test(name) ||
          /^xl\/drawings\/drawing\d+\.xml$/.test(name) ||
          /^xl\/drawings\/_rels\/drawing\d+\.xml\.rels$/.test(name) ||
          name.startsWith("xl/media/") ||
          /^xl\/charts\/chart\d+\.xml$/.test(name)
        );
      },
    });
    const files = new Map<string, Uint8Array>();
    for (const [name, content] of Object.entries(extracted)) {
      files.set(name.toLowerCase(), content);
    }
    const getFile = (path: string) => files.get(path.toLowerCase());
    const targets = parseSheetTargets(getFile);
    for (const [sheetName, sheetPath] of targets) {
      const sheetBase = sheetPath.split("/").pop() ?? "";
      const sheetRelsBytes = getFile(
        `xl/worksheets/_rels/${sheetBase}.rels`,
      );
      if (!sheetRelsBytes) continue;
      const sheetRels = parseRelationshipMap(strFromU8(sheetRelsBytes));
      const drawingPaths: string[] = [];
      for (const rel of sheetRels.values()) {
        if (!rel.type.toLowerCase().endsWith("/drawing")) continue;
        const path = resolveZipPath("xl/worksheets", rel.target);
        if (!drawingPaths.includes(path)) drawingPaths.push(path);
      }
      if (drawingPaths.length === 0) continue;
      const images: XlsxSheetImage[] = [];
      const charts: XlsxSheetChart[] = [];
      const shapes: XlsxSheetShape[] = [];
      for (const drawingPath of drawingPaths) {
        const drawingBytes = getFile(drawingPath);
        if (!drawingBytes) continue;
        const drawingDir = drawingPath.split("/").slice(0, -1).join("/");
        const drawingBase = drawingPath.split("/").pop() ?? "";
        const relsBytes = getFile(
          `${drawingDir}/_rels/${drawingBase}.rels`,
        );
        const rels = parseRelationshipMap(
          relsBytes ? strFromU8(relsBytes) : undefined,
        );
        for (const raw of parseDrawingAnchors(strFromU8(drawingBytes))) {
          if (raw.picXml !== undefined) {
            const image = parsePicture(
              raw.picXml,
              raw.anchor,
              rels,
              drawingDir,
              getFile,
            );
            if (image) images.push(image);
          }
          if (raw.graphicFrameXml !== undefined) {
            const chart = parseChartFrame(
              raw.graphicFrameXml,
              raw.anchor,
              rels,
              drawingDir,
              getFile,
            );
            if (chart) charts.push(chart);
          }
          if (raw.shapeXml !== undefined) {
            const shape = parseShape(raw.shapeXml, raw.anchor);
            if (shape) shapes.push(shape);
          }
          if (raw.connectorXml !== undefined) {
            const connector = parseConnector(raw.connectorXml, raw.anchor);
            if (connector) shapes.push(connector);
          }
        }
      }
      if (images.length > 0 || charts.length > 0 || shapes.length > 0) {
        result.set(sheetName, { images, charts, shapes });
      }
    }
  } catch {
    // @ignore-catch — 图片/图表解析失败不阻断表格预览
    return result;
  }
  return result;
}

const CHART_PALETTE = [
  "#4472C4",
  "#ED7D31",
  "#A5A5A5",
  "#FFC000",
  "#5B9BD5",
  "#70AD47",
  "#264478",
  "#9E480E",
  "#43682B",
  "#7CAFDD",
];

function seriesColor(chart: XlsxSheetChart, index: number): string {
  return (
    chart.series[index]?.color ??
    CHART_PALETTE[index % CHART_PALETTE.length]!
  );
}

function escapeXml(text: string): string {
  return text
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;")
    .replace(/'/g, "&#39;");
}

function formatNumber(value: number): string {
  if (Number.isInteger(value)) return String(value);
  return String(Math.round(value * 100) / 100);
}

function buildTicks(
  minRaw: number,
  maxRaw: number,
  includeZero: boolean,
): { min: number; max: number; ticks: number[] } {
  let lo = includeZero ? Math.min(0, minRaw) : minRaw;
  let hi = includeZero ? Math.max(0, maxRaw) : maxRaw;
  if (!Number.isFinite(lo)) lo = 0;
  if (!Number.isFinite(hi)) hi = 1;
  if (lo === hi) {
    if (lo === 0) {
      hi = 1;
    } else {
      const pad = Math.abs(lo) * 0.2;
      lo -= pad;
      hi += pad;
      if (includeZero && lo > 0) lo = 0;
    }
  }
  const span = hi - lo;
  const rawStep = span / 4;
  const magnitude = Math.pow(10, Math.floor(Math.log10(rawStep)));
  const norm = rawStep / magnitude;
  const step =
    (norm <= 1 ? 1 : norm <= 2 ? 2 : norm <= 5 ? 5 : 10) * magnitude;
  const niceLo = Math.floor(lo / step + 1e-9) * step;
  const niceHi = Math.ceil(hi / step - 1e-9) * step;
  const ticks: number[] = [];
  const count = Math.round((niceHi - niceLo) / step);
  for (let i = 0; i <= count; i += 1) {
    ticks.push(Number((niceLo + i * step).toFixed(10)));
  }
  return { min: niceLo, max: niceHi, ticks };
}

function categoryCount(chart: XlsxSheetChart): number {
  let count = chart.series[0]?.categories.length ?? 0;
  for (const series of chart.series) {
    count = Math.max(count, series.values.length);
  }
  return count;
}

function collectValues(chart: XlsxSheetChart): number[] {
  const values: number[] = [];
  for (const series of chart.series) {
    for (const value of series.values) {
      if (value !== null && Number.isFinite(value)) values.push(value);
    }
  }
  return values;
}

function pushNoData(parts: string[], w: number, h: number): void {
  parts.push(
    `<text x="${formatNumber(w / 2)}" y="${formatNumber(h / 2)}" text-anchor="middle" font-size="12" fill="#9ca3af" font-family="sans-serif">无数据</text>`,
  );
}

function pushCategoryLabels(
  parts: string[],
  chart: XlsxSheetChart,
  count: number,
  plotLeft: number,
  plotTop: number,
  plotH: number,
  plotW: number,
): void {
  if (count <= 0) return;
  const categories = chart.series[0]?.categories ?? [];
  const bandW = plotW / count;
  const step = Math.max(1, Math.ceil((count * 36) / Math.max(1, plotW)));
  for (let i = 0; i < count; i += step) {
    const label = categories[i] ?? "";
    if (!label) continue;
    const x = plotLeft + bandW * (i + 0.5);
    const text = label.length > 8 ? `${label.slice(0, 7)}…` : label;
    parts.push(
      `<text x="${formatNumber(x)}" y="${formatNumber(plotTop + plotH + 14)}" text-anchor="middle" font-size="10" fill="#4b5563" font-family="sans-serif">${escapeXml(text)}</text>`,
    );
  }
}

interface XlsxStackRange {
  low: number;
  high: number;
}

/** 堆积柱/条形图各分段的数值区间（percentStacked 归一化为 0–100） */
function computeStackRanges(
  chart: XlsxSheetChart,
  count: number,
): Array<Array<XlsxStackRange | null>> | null {
  if (!chart.stacking) return null;
  const percent = chart.stacking === "percentStacked";
  const totals = new Array<number>(count).fill(0);
  if (percent) {
    for (const series of chart.series) {
      for (let ci = 0; ci < count; ci += 1) {
        const value = series.values[ci];
        if (typeof value === "number" && Number.isFinite(value)) {
          totals[ci]! += Math.abs(value);
        }
      }
    }
  }
  const posAcc = new Array<number>(count).fill(0);
  const negAcc = new Array<number>(count).fill(0);
  return chart.series.map((series) => {
    const ranges: Array<XlsxStackRange | null> = [];
    for (let ci = 0; ci < count; ci += 1) {
      const raw = series.values[ci];
      if (raw === null || raw === undefined || !Number.isFinite(raw)) {
        ranges.push(null);
        continue;
      }
      const value = percent
        ? totals[ci]! > 0
          ? (Math.abs(raw) / totals[ci]!) * 100 * (raw < 0 ? -1 : 1)
          : 0
        : raw;
      if (value >= 0) {
        const low = posAcc[ci]!;
        const high = low + value;
        posAcc[ci] = high;
        ranges.push({ low, high });
      } else {
        const high = negAcc[ci]!;
        const low = high + value;
        negAcc[ci] = low;
        ranges.push({ low, high });
      }
    }
    return ranges;
  });
}

function buildColumnSvg(
  parts: string[],
  chart: XlsxSheetChart,
  plotLeft: number,
  plotTop: number,
  plotW: number,
  plotH: number,
  w: number,
  h: number,
): void {
  const count = categoryCount(chart);
  const stackedRanges = computeStackRanges(chart, count);
  const values = collectValues(chart);
  if (count === 0 || values.length === 0) {
    pushNoData(parts, w, h);
    return;
  }
  const percentStacked = chart.stacking === "percentStacked";
  const extent: number[] = [];
  if (stackedRanges) {
    for (const seriesRanges of stackedRanges) {
      for (const segment of seriesRanges) {
        if (segment) extent.push(segment.low, segment.high);
      }
    }
  } else {
    extent.push(...values);
  }
  if (extent.length === 0) {
    pushNoData(parts, w, h);
    return;
  }
  const { min, max, ticks } = percentStacked
    ? buildTicks(0, 100, true)
    : buildTicks(Math.min(...extent), Math.max(...extent), true);
  const tickSuffix = percentStacked ? "%" : "";
  const range = max - min || 1;
  const yOf = (value: number) =>
    plotTop + plotH - ((value - min) / range) * plotH;
  for (const tick of ticks) {
    const y = yOf(tick);
    parts.push(
      `<line x1="${formatNumber(plotLeft)}" y1="${formatNumber(y)}" x2="${formatNumber(plotLeft + plotW)}" y2="${formatNumber(y)}" stroke="#e5e7eb" stroke-width="1"/>`,
    );
    parts.push(
      `<text x="${formatNumber(plotLeft - 6)}" y="${formatNumber(y + 3)}" text-anchor="end" font-size="10" fill="#6b7280" font-family="sans-serif">${escapeXml(formatNumber(tick) + tickSuffix)}</text>`,
    );
  }
  parts.push(
    `<line x1="${formatNumber(plotLeft)}" y1="${formatNumber(plotTop)}" x2="${formatNumber(plotLeft)}" y2="${formatNumber(plotTop + plotH)}" stroke="#9ca3af"/>`,
  );
  parts.push(
    `<line x1="${formatNumber(plotLeft)}" y1="${formatNumber(plotTop + plotH)}" x2="${formatNumber(plotLeft + plotW)}" y2="${formatNumber(plotTop + plotH)}" stroke="#9ca3af"/>`,
  );
  const bandW = plotW / count;
  const seriesCount = Math.max(1, chart.series.length);
  const groupW = Math.max(2, Math.min(bandW * 0.7, 48));
  const barW = stackedRanges ? groupW : Math.max(0.5, groupW / seriesCount);
  const zeroY = yOf(Math.max(min, Math.min(max, 0)));
  chart.series.forEach((series, si) => {
    const color = seriesColor(chart, si);
    if (stackedRanges) {
      const ranges = stackedRanges[si] ?? [];
      for (let ci = 0; ci < count; ci += 1) {
        const segment = ranges[ci];
        if (!segment) continue;
        const yTop = yOf(segment.high);
        const yBottom = yOf(segment.low);
        const x = plotLeft + bandW * ci + (bandW - groupW) / 2;
        parts.push(
          `<rect x="${formatNumber(x)}" y="${formatNumber(Math.min(yTop, yBottom))}" width="${formatNumber(Math.max(0.5, barW - 1))}" height="${formatNumber(Math.max(0.5, Math.abs(yBottom - yTop)))}" fill="${color}"/>`,
        );
      }
      return;
    }
    series.values.forEach((value, ci) => {
      if (value === null || !Number.isFinite(value)) return;
      const yValue = yOf(value);
      const x = plotLeft + bandW * ci + (bandW - groupW) / 2 + barW * si;
      const y = Math.min(yValue, zeroY);
      const barH = Math.max(0.5, Math.abs(zeroY - yValue));
      parts.push(
        `<rect x="${formatNumber(x)}" y="${formatNumber(y)}" width="${formatNumber(Math.max(0.5, barW - 1))}" height="${formatNumber(barH)}" fill="${color}"/>`,
      );
    });
  });
  pushCategoryLabels(parts, chart, count, plotLeft, plotTop, plotH, plotW);
}

function buildBarSvg(
  parts: string[],
  chart: XlsxSheetChart,
  plotLeft: number,
  plotTop: number,
  plotW: number,
  plotH: number,
  w: number,
  h: number,
): void {
  const count = categoryCount(chart);
  const stackedRanges = computeStackRanges(chart, count);
  const values = collectValues(chart);
  if (count === 0 || values.length === 0) {
    pushNoData(parts, w, h);
    return;
  }
  const percentStacked = chart.stacking === "percentStacked";
  const extent: number[] = [];
  if (stackedRanges) {
    for (const seriesRanges of stackedRanges) {
      for (const segment of seriesRanges) {
        if (segment) extent.push(segment.low, segment.high);
      }
    }
  } else {
    extent.push(...values);
  }
  if (extent.length === 0) {
    pushNoData(parts, w, h);
    return;
  }
  const { min, max, ticks } = percentStacked
    ? buildTicks(0, 100, true)
    : buildTicks(Math.min(...extent), Math.max(...extent), true);
  const tickSuffix = percentStacked ? "%" : "";
  const range = max - min || 1;
  const xOf = (value: number) =>
    plotLeft + ((value - min) / range) * plotW;
  for (const tick of ticks) {
    const x = xOf(tick);
    parts.push(
      `<line x1="${formatNumber(x)}" y1="${formatNumber(plotTop)}" x2="${formatNumber(x)}" y2="${formatNumber(plotTop + plotH)}" stroke="#e5e7eb" stroke-width="1"/>`,
    );
    parts.push(
      `<text x="${formatNumber(x)}" y="${formatNumber(plotTop + plotH + 14)}" text-anchor="middle" font-size="10" fill="#6b7280" font-family="sans-serif">${escapeXml(formatNumber(tick) + tickSuffix)}</text>`,
    );
  }
  parts.push(
    `<line x1="${formatNumber(plotLeft)}" y1="${formatNumber(plotTop)}" x2="${formatNumber(plotLeft)}" y2="${formatNumber(plotTop + plotH)}" stroke="#9ca3af"/>`,
  );
  parts.push(
    `<line x1="${formatNumber(plotLeft)}" y1="${formatNumber(plotTop + plotH)}" x2="${formatNumber(plotLeft + plotW)}" y2="${formatNumber(plotTop + plotH)}" stroke="#9ca3af"/>`,
  );
  const bandH = plotH / count;
  const seriesCount = Math.max(1, chart.series.length);
  const groupH = Math.max(2, Math.min(bandH * 0.7, 36));
  const barH = stackedRanges ? groupH : Math.max(0.5, groupH / seriesCount);
  const zeroX = xOf(Math.max(min, Math.min(max, 0)));
  chart.series.forEach((series, si) => {
    const color = seriesColor(chart, si);
    if (stackedRanges) {
      const ranges = stackedRanges[si] ?? [];
      for (let ci = 0; ci < count; ci += 1) {
        const segment = ranges[ci];
        if (!segment) continue;
        const xLeft = xOf(segment.low);
        const xRight = xOf(segment.high);
        const y = plotTop + bandH * ci + (bandH - groupH) / 2;
        parts.push(
          `<rect x="${formatNumber(Math.min(xLeft, xRight))}" y="${formatNumber(y)}" width="${formatNumber(Math.max(0.5, Math.abs(xRight - xLeft)))}" height="${formatNumber(Math.max(0.5, groupH - 1))}" fill="${color}"/>`,
        );
      }
      return;
    }
    series.values.forEach((value, ci) => {
      if (value === null || !Number.isFinite(value)) return;
      const xValue = xOf(value);
      const y = plotTop + bandH * ci + (bandH - groupH) / 2 + barH * si;
      const x = Math.min(xValue, zeroX);
      const barW = Math.max(0.5, Math.abs(xValue - zeroX));
      parts.push(
        `<rect x="${formatNumber(x)}" y="${formatNumber(y)}" width="${formatNumber(barW)}" height="${formatNumber(Math.max(0.5, barH - 1))}" fill="${color}"/>`,
      );
    });
  });
  const categories = chart.series[0]?.categories ?? [];
  const step = Math.max(1, Math.ceil(18 / Math.max(1, bandH)));
  for (let i = 0; i < count; i += step) {
    const label = categories[i] ?? "";
    if (!label) continue;
    const y = plotTop + bandH * (i + 0.5) + 3;
    const text = label.length > 8 ? `${label.slice(0, 7)}…` : label;
    parts.push(
      `<text x="${formatNumber(plotLeft - 6)}" y="${formatNumber(y)}" text-anchor="end" font-size="10" fill="#4b5563" font-family="sans-serif">${escapeXml(text)}</text>`,
    );
  }
}

function buildLineSvg(
  parts: string[],
  chart: XlsxSheetChart,
  plotLeft: number,
  plotTop: number,
  plotW: number,
  plotH: number,
  w: number,
  h: number,
): void {
  const count = categoryCount(chart);
  const stackedRanges = computeStackRanges(chart, count);
  const values = collectValues(chart);
  if (count === 0 || values.length === 0) {
    pushNoData(parts, w, h);
    return;
  }
  const percentStacked = chart.stacking === "percentStacked";
  const extent: number[] = [];
  if (stackedRanges) {
    for (const seriesRanges of stackedRanges) {
      for (const segment of seriesRanges) {
        if (segment) extent.push(segment.low, segment.high);
      }
    }
  } else {
    extent.push(...values);
  }
  if (extent.length === 0) {
    pushNoData(parts, w, h);
    return;
  }
  const { min, max, ticks } = percentStacked
    ? buildTicks(0, 100, true)
    : buildTicks(Math.min(...extent), Math.max(...extent), true);
  const tickSuffix = percentStacked ? "%" : "";
  const range = max - min || 1;
  const yOf = (value: number) =>
    plotTop + plotH - ((value - min) / range) * plotH;
  for (const tick of ticks) {
    const y = yOf(tick);
    parts.push(
      `<line x1="${formatNumber(plotLeft)}" y1="${formatNumber(y)}" x2="${formatNumber(plotLeft + plotW)}" y2="${formatNumber(y)}" stroke="#e5e7eb" stroke-width="1"/>`,
    );
    parts.push(
      `<text x="${formatNumber(plotLeft - 6)}" y="${formatNumber(y + 3)}" text-anchor="end" font-size="10" fill="#6b7280" font-family="sans-serif">${escapeXml(formatNumber(tick) + tickSuffix)}</text>`,
    );
  }
  parts.push(
    `<line x1="${formatNumber(plotLeft)}" y1="${formatNumber(plotTop)}" x2="${formatNumber(plotLeft)}" y2="${formatNumber(plotTop + plotH)}" stroke="#9ca3af"/>`,
  );
  parts.push(
    `<line x1="${formatNumber(plotLeft)}" y1="${formatNumber(plotTop + plotH)}" x2="${formatNumber(plotLeft + plotW)}" y2="${formatNumber(plotTop + plotH)}" stroke="#9ca3af"/>`,
  );
  const bandW = plotW / count;
  chart.series.forEach((series, si) => {
    const color = seriesColor(chart, si);
    const ranges = stackedRanges?.[si];
    const linePoints: string[] = [];
    const circles: string[] = [];
    const flush = () => {
      if (linePoints.length >= 2) {
        parts.push(
          `<polyline points="${linePoints.join(" ")}" fill="none" stroke="${color}" stroke-width="1.5"/>`,
        );
      }
      linePoints.length = 0;
    };
    series.values.forEach((value, ci) => {
      let plotValue: number | null = value;
      if (stackedRanges) {
        const segment = ranges?.[ci] ?? null;
        if (
          segment === null ||
          value === null ||
          value === undefined ||
          !Number.isFinite(value)
        ) {
          plotValue = null;
        } else {
          plotValue = value >= 0 ? segment.high : segment.low;
        }
      }
      if (plotValue === null || !Number.isFinite(plotValue)) {
        flush();
        return;
      }
      const x = plotLeft + bandW * (ci + 0.5);
      const y = yOf(plotValue);
      linePoints.push(`${formatNumber(x)},${formatNumber(y)}`);
      circles.push(
        `<circle cx="${formatNumber(x)}" cy="${formatNumber(y)}" r="2.2" fill="${color}"/>`,
      );
    });
    flush();
    parts.push(...circles);
  });
  pushCategoryLabels(parts, chart, count, plotLeft, plotTop, plotH, plotW);
}

function buildPieSvg(
  parts: string[],
  chart: XlsxSheetChart,
  plotLeft: number,
  plotTop: number,
  plotW: number,
  plotH: number,
  w: number,
  h: number,
): void {
  const series = chart.series[0];
  const slices = (series?.values ?? [])
    .map((value, index) => ({
      value: value !== null && Number.isFinite(value) && value > 0 ? value : 0,
      label: series?.categories[index] ?? `#${index + 1}`,
    }))
    .filter((item) => item.value > 0);
  const total = slices.reduce((sum, item) => sum + item.value, 0);
  if (slices.length === 0 || total <= 0) {
    pushNoData(parts, w, h);
    return;
  }
  const cx = plotLeft + plotW / 2;
  const cy = plotTop + plotH / 2;
  const radius = Math.max(8, Math.min(plotW, plotH) / 2 * 0.95);
  const doughnut = chart.kind === "doughnut";
  const labelRadius = doughnut ? radius * 0.78 : radius * 0.62;
  let angle = -Math.PI / 2;
  slices.forEach((slice, index) => {
    const fraction = slice.value / total;
    const sweep = fraction * Math.PI * 2;
    const color = CHART_PALETTE[index % CHART_PALETTE.length]!;
    if (slices.length === 1 || fraction >= 0.9999) {
      parts.push(
        `<circle cx="${formatNumber(cx)}" cy="${formatNumber(cy)}" r="${formatNumber(radius)}" fill="${color}"/>`,
      );
    } else {
      const end = angle + sweep;
      const x1 = cx + radius * Math.cos(angle);
      const y1 = cy + radius * Math.sin(angle);
      const x2 = cx + radius * Math.cos(end);
      const y2 = cy + radius * Math.sin(end);
      const large = sweep > Math.PI ? 1 : 0;
      parts.push(
        `<path d="M ${formatNumber(cx)} ${formatNumber(cy)} L ${formatNumber(x1)} ${formatNumber(y1)} A ${formatNumber(radius)} ${formatNumber(radius)} 0 ${large} 1 ${formatNumber(x2)} ${formatNumber(y2)} Z" fill="${color}" stroke="#ffffff" stroke-width="0.5"/>`,
      );
      if (fraction >= 0.08) {
        const mid = angle + sweep / 2;
        const lx = cx + labelRadius * Math.cos(mid);
        const ly = cy + labelRadius * Math.sin(mid);
        parts.push(
          `<text x="${formatNumber(lx)}" y="${formatNumber(ly + 3)}" text-anchor="middle" font-size="10" fill="#ffffff" font-weight="600" font-family="sans-serif">${Math.round(fraction * 100)}%</text>`,
        );
      }
    }
    angle += sweep;
  });
  if (doughnut) {
    parts.push(
      `<circle cx="${formatNumber(cx)}" cy="${formatNumber(cy)}" r="${formatNumber(radius * 0.55)}" fill="#ffffff"/>`,
    );
  }
}

function buildScatterSvg(
  parts: string[],
  chart: XlsxSheetChart,
  plotLeft: number,
  plotTop: number,
  plotW: number,
  plotH: number,
  w: number,
  h: number,
): void {
  const allX: number[] = [];
  const allY: number[] = [];
  const pointsBySeries = chart.series.map((series) => {
    const points: Array<{ x: number; y: number }> = [];
    series.values.forEach((yValue, index) => {
      const xValue = series.xs?.[index];
      if (
        xValue === null ||
        xValue === undefined ||
        !Number.isFinite(xValue) ||
        yValue === null ||
        !Number.isFinite(yValue)
      ) {
        return;
      }
      points.push({ x: xValue, y: yValue });
      allX.push(xValue);
      allY.push(yValue);
    });
    return points;
  });
  if (allX.length === 0 || allY.length === 0) {
    pushNoData(parts, w, h);
    return;
  }
  const xTicks = buildTicks(Math.min(...allX), Math.max(...allX), false);
  const yTicks = buildTicks(Math.min(...allY), Math.max(...allY), false);
  const xRange = xTicks.max - xTicks.min || 1;
  const yRange = yTicks.max - yTicks.min || 1;
  const xOf = (value: number) =>
    plotLeft + ((value - xTicks.min) / xRange) * plotW;
  const yOf = (value: number) =>
    plotTop + plotH - ((value - yTicks.min) / yRange) * plotH;
  for (const tick of yTicks.ticks) {
    const y = yOf(tick);
    parts.push(
      `<line x1="${formatNumber(plotLeft)}" y1="${formatNumber(y)}" x2="${formatNumber(plotLeft + plotW)}" y2="${formatNumber(y)}" stroke="#e5e7eb" stroke-width="1"/>`,
    );
    parts.push(
      `<text x="${formatNumber(plotLeft - 6)}" y="${formatNumber(y + 3)}" text-anchor="end" font-size="10" fill="#6b7280" font-family="sans-serif">${escapeXml(formatNumber(tick))}</text>`,
    );
  }
  for (const tick of xTicks.ticks) {
    const x = xOf(tick);
    parts.push(
      `<line x1="${formatNumber(x)}" y1="${formatNumber(plotTop)}" x2="${formatNumber(x)}" y2="${formatNumber(plotTop + plotH)}" stroke="#e5e7eb" stroke-width="1"/>`,
    );
    parts.push(
      `<text x="${formatNumber(x)}" y="${formatNumber(plotTop + plotH + 14)}" text-anchor="middle" font-size="10" fill="#6b7280" font-family="sans-serif">${escapeXml(formatNumber(tick))}</text>`,
    );
  }
  parts.push(
    `<line x1="${formatNumber(plotLeft)}" y1="${formatNumber(plotTop)}" x2="${formatNumber(plotLeft)}" y2="${formatNumber(plotTop + plotH)}" stroke="#9ca3af"/>`,
  );
  parts.push(
    `<line x1="${formatNumber(plotLeft)}" y1="${formatNumber(plotTop + plotH)}" x2="${formatNumber(plotLeft + plotW)}" y2="${formatNumber(plotTop + plotH)}" stroke="#9ca3af"/>`,
  );
  pointsBySeries.forEach((points, si) => {
    const color = seriesColor(chart, si);
    for (const point of points) {
      parts.push(
        `<circle cx="${formatNumber(xOf(point.x))}" cy="${formatNumber(yOf(point.y))}" r="3" fill="${color}"/>`,
      );
    }
  });
}

/** 生成常用图表的轻量 SVG（标题、图例、分类轴与数值轴） */
export function buildXlsxChartSvg(
  chart: XlsxSheetChart,
  width: number,
  height: number,
): string {
  const w = Math.max(160, Math.round(width));
  const h = Math.max(100, Math.round(height));
  const parts: string[] = [
    `<rect x="0.5" y="0.5" width="${w - 1}" height="${h - 1}" rx="4" fill="#ffffff" stroke="#d1d5db"/>`,
  ];
  if (!chart.kind) {
    pushNoData(parts, w, h);
    return `<svg xmlns="http://www.w3.org/2000/svg" width="${w}" height="${h}" viewBox="0 0 ${w} ${h}" role="img">${parts.join("")}</svg>`;
  }
  let top = 10;
  if (chart.title) {
    parts.push(
      `<text x="${formatNumber(w / 2)}" y="${formatNumber(top + 12)}" text-anchor="middle" font-size="13" font-weight="600" fill="#111827" font-family="sans-serif">${escapeXml(chart.title)}</text>`,
    );
    top += 24;
  }
  const legendItems: Array<{ label: string; color: string }> = [];
  if (chart.kind === "pie" || chart.kind === "doughnut") {
    const first = chart.series[0];
    // 与 buildPieSvg 一致：仅正值参与扇区/环形绘制，图例按过滤后的顺序分配颜色，
    // 否则存在 0/负值时图例颜色会与实际扇区错位
    (first?.values ?? []).forEach((value, index) => {
      if (
        value === null ||
        value === undefined ||
        !Number.isFinite(value) ||
        value <= 0
      ) {
        return;
      }
      legendItems.push({
        label: first?.categories[index] || `#${index + 1}`,
        color:
          CHART_PALETTE[legendItems.length % CHART_PALETTE.length]!,
      });
    });
  } else {
    chart.series.forEach((series, index) => {
      legendItems.push({
        label: series.name,
        color: seriesColor(chart, index),
      });
    });
  }
  const showLegend = chart.showLegend === true && legendItems.length > 0;
  if (showLegend) {
    const widths = legendItems.map((item) =>
      Math.min(140, Math.max(30, item.label.length * 6 + 16)),
    );
    const total = widths.reduce((sum, value) => sum + value, 0);
    let lx = Math.max(8, (w - total) / 2);
    const legendY = h - 8;
    const items: string[] = [];
    legendItems.forEach((item, index) => {
      items.push(
        `<rect x="${formatNumber(lx)}" y="${formatNumber(legendY - 8)}" width="8" height="8" rx="1" fill="${item.color}"/>`,
      );
      const label =
        item.label.length > 14
          ? `${item.label.slice(0, 13)}…`
          : item.label;
      items.push(
        `<text x="${formatNumber(lx + 11)}" y="${formatNumber(legendY)}" font-size="10" fill="#4b5563" font-family="sans-serif">${escapeXml(label)}</text>`,
      );
      lx += widths[index]!;
    });
    parts.push(`<g data-chart-legend="true">${items.join("")}</g>`);
  }
  const legendHeight = showLegend ? 18 : 4;
  const left = chart.kind === "bar" ? 64 : 44;
  const right = 12;
  const bottom = 22 + legendHeight;
  const plotLeft = left;
  const plotTop = top;
  const plotW = Math.max(24, w - left - right);
  const plotH = Math.max(24, h - top - bottom);

  if (chart.kind === "column") {
    buildColumnSvg(parts, chart, plotLeft, plotTop, plotW, plotH, w, h);
  } else if (chart.kind === "bar") {
    buildBarSvg(parts, chart, plotLeft, plotTop, plotW, plotH, w, h);
  } else if (chart.kind === "line") {
    buildLineSvg(parts, chart, plotLeft, plotTop, plotW, plotH, w, h);
  } else if (chart.kind === "pie" || chart.kind === "doughnut") {
    buildPieSvg(parts, chart, plotLeft, plotTop, plotW, plotH, w, h);
  } else {
    buildScatterSvg(parts, chart, plotLeft, plotTop, plotW, plotH, w, h);
  }
  return `<svg xmlns="http://www.w3.org/2000/svg" width="${w}" height="${h}" viewBox="0 0 ${w} ${h}" role="img">${parts.join("")}</svg>`;
}
