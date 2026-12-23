/**
 * Excel 工作表注解解析：批注（comments*.xml）、超链接（hyperlinks + 关系）、网格线开关。
 */
import { strFromU8, unzipSync } from "fflate";
import { parseSheetTargets } from "./xlsxStyles";

export interface XlsxCellHyperlink {
  href?: string;
  location?: string;
  tooltip?: string;
}

export interface XlsxCellComment {
  text: string;
  author?: string;
}

export interface XlsxAutoFilterCondition {
  operator?: string;
  value: string;
}

export interface XlsxAutoFilterColumn {
  /** 相对 autoFilter 区域起始列的偏移（0-based） */
  colId: number;
  values?: string[];
  conditions?: XlsxAutoFilterCondition[];
}

export interface XlsxAutoFilter {
  /** 筛选区域（如 A1:D20） */
  ref: string;
  columns: XlsxAutoFilterColumn[];
}

/** 行列分组层级（key 为工作表绝对 0-based 行/列号） */
export interface XlsxSheetOutline {
  rows: Map<number, number>;
  cols: Map<number, number>;
}

/** 打印设置（只读提示，不生成打印分页） */
export interface XlsxPrintSetup {
  printArea?: string;
  orientation?: "portrait" | "landscape";
  paperSize?: number;
  scale?: number;
  fitToWidth?: number;
  fitToHeight?: number;
}

export interface XlsxSheetAnnotations {
  comments: Map<string, XlsxCellComment>;
  hyperlinks: Map<string, XlsxCellHyperlink>;
  /** 显式自定义行高（row customHeight="1"）的绝对 0-based 行号集合 */
  customRowHeights: Set<number>;
  /** false 表示工作表关闭网格线（showGridLines="0"） */
  showGridLines?: boolean;
  /** 自动筛选区域与条件（只读展示，不实际过滤） */
  autoFilter?: XlsxAutoFilter;
  /** 行列分组层级（outlineLevel） */
  outline?: XlsxSheetOutline;
  /** 打印区域与页面设置 */
  printSetup?: XlsxPrintSetup;
}

function readXmlAttr(tag: string, name: string): string | undefined {
  const match = new RegExp(`(?:^|\\s)${name}="([^"]*)"`).exec(tag);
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

function resolvePath(baseDir: string, target: string): string {
  const clean = target.replace(/^\/+/, "");
  if (target.startsWith("/")) return clean.toLowerCase();
  const parts = baseDir.split("/").filter(Boolean);
  for (const seg of clean.split("/")) {
    if (seg === "..") parts.pop();
    else if (seg && seg !== ".") parts.push(seg);
  }
  return parts.join("/").toLowerCase();
}

function parseRelationships(xml: string | undefined): Map<string, string> {
  const rels = new Map<string, string>();
  if (!xml) return rels;
  for (const match of xml.matchAll(/<Relationship\b[^>]*>/g)) {
    const id = readXmlAttr(match[0], "Id");
    const target = readXmlAttr(match[0], "Target");
    if (id && target) rels.set(id, target);
  }
  return rels;
}

function parseCellRef(ref: string): { row: number; col: number } | null {
  const match = /^([A-Za-z]+)(\d+)$/.exec(ref.trim());
  if (!match) return null;
  let col = 0;
  for (const ch of match[1]!.toUpperCase()) {
    col = col * 26 + (ch.charCodeAt(0) - 64);
  }
  return { row: Number(match[2]) - 1, col: col - 1 };
}

function columnLetters(col: number): string {
  let n = col + 1;
  let label = "";
  while (n > 0) {
    const rem = (n - 1) % 26;
    label = String.fromCharCode(65 + rem) + label;
    n = Math.floor((n - 1) / 26);
  }
  return label;
}

/** 展开 "A1" 或 "A1:B3" 为单元格地址列表（上限 1000，防超大区域） */
function expandRef(ref: string): string[] {
  const [startRaw, endRaw] = ref.trim().split(":");
  const start = parseCellRef(startRaw ?? "");
  if (!start) return [];
  if (!endRaw) return [`${columnLetters(start.col)}${start.row + 1}`];
  const end = parseCellRef(endRaw);
  if (!end) return [];
  const out: string[] = [];
  const r1 = Math.min(start.row, end.row);
  const r2 = Math.max(start.row, end.row);
  const c1 = Math.min(start.col, end.col);
  const c2 = Math.max(start.col, end.col);
  for (let r = r1; r <= r2 && out.length < 1000; r += 1) {
    for (let c = c1; c <= c2 && out.length < 1000; c += 1) {
      out.push(`${columnLetters(c)}${r + 1}`);
    }
  }
  return out;
}

function parseComments(xml: string): Map<string, XlsxCellComment> {
  const comments = new Map<string, XlsxCellComment>();
  const authors = Array.from(xml.matchAll(/<author>([\s\S]*?)<\/author>/g)).map(
    (m) => decodeXml((m[1] ?? "").trim()),
  );
  const re = /<comment\b([^>]*?)(?:\/>|>([\s\S]*?)<\/comment>)/g;
  let match: RegExpExecArray | null;
  while ((match = re.exec(xml)) !== null) {
    const tag = `<comment ${match[1] ?? ""}>`;
    const ref = readXmlAttr(tag, "ref");
    if (!ref) continue;
    const body = match[2] ?? "";
    const texts = Array.from(
      body.matchAll(/<t(?:\s[^>]*)?>([\s\S]*?)<\/t>/g),
    ).map((m) => decodeXml(m[1] ?? ""));
    const text = texts.join("").trim();
    if (!text) continue;
    const authorIdRaw = readXmlAttr(tag, "authorId");
    const author =
      authorIdRaw !== undefined && Number.isInteger(Number(authorIdRaw))
        ? authors[Number(authorIdRaw)]
        : undefined;
    comments.set(ref.toUpperCase(), {
      text,
      ...(author ? { author } : {}),
    });
  }
  return comments;
}

function parseHyperlinks(
  sheetXml: string,
  sheetRels: Map<string, string>,
): Map<string, XlsxCellHyperlink> {
  const hyperlinks = new Map<string, XlsxCellHyperlink>();
  const block =
    /<hyperlinks\b[^>]*>([\s\S]*?)<\/hyperlinks>/.exec(sheetXml)?.[1];
  if (!block) return hyperlinks;
  for (const match of block.matchAll(/<hyperlink\b([^>]*?)\/?>/g)) {
    const tag = `<hyperlink ${match[1] ?? ""}>`;
    const ref = readXmlAttr(tag, "ref");
    if (!ref) continue;
    const rid = readXmlAttr(tag, "r:id");
    const location = readXmlAttr(tag, "location");
    const tooltip = readXmlAttr(tag, "tooltip");
    const href = rid ? sheetRels.get(rid) : undefined;
    if (!href && !location) continue;
    const link: XlsxCellHyperlink = {
      ...(href ? { href } : {}),
      ...(location ? { location } : {}),
      ...(tooltip ? { tooltip: decodeXml(tooltip) } : {}),
    };
    for (const addr of expandRef(ref)) hyperlinks.set(addr, link);
  }
  return hyperlinks;
}

function parseAutoFilter(sheetXml: string): XlsxAutoFilter | undefined {
  const match =
    /<autoFilter\b([^>]*?)(?:\/>|>([\s\S]*?)<\/autoFilter>)/.exec(sheetXml);
  if (!match) return undefined;
  const openTag = `<autoFilter ${match[1] ?? ""}>`;
  const ref = readXmlAttr(openTag, "ref");
  if (!ref) return undefined;
  const body = match[2] ?? "";
  const columns: XlsxAutoFilterColumn[] = [];
  const colRe =
    /<filterColumn\b([^>]*?)(?:\/>|>([\s\S]*?)<\/filterColumn>)/g;
  let colMatch: RegExpExecArray | null;
  while ((colMatch = colRe.exec(body)) !== null) {
    const colOpen = `<filterColumn ${colMatch[1] ?? ""}>`;
    const colIdRaw = readXmlAttr(colOpen, "colId");
    if (colIdRaw === undefined) continue;
    const colId = Number(colIdRaw);
    if (!Number.isInteger(colId) || colId < 0) continue;
    const colBody = colMatch[2] ?? "";
    const values: string[] = [];
    const filtersBlock =
      /<filters\b[^>]*>([\s\S]*?)<\/filters>/.exec(colBody)?.[1] ?? "";
    for (const fm of filtersBlock.matchAll(
      /<filter\b[^>]*\bval="([^"]*)"/g,
    )) {
      values.push(decodeXml(fm[1] ?? ""));
    }
    const conditions: XlsxAutoFilterCondition[] = [];
    const customBlock =
      /<customFilters\b[^>]*>([\s\S]*?)<\/customFilters>/.exec(colBody)?.[1] ??
      "";
    for (const cm of customBlock.matchAll(/<customFilter\b[^>]*>/g)) {
      const val = readXmlAttr(cm[0], "val");
      if (val === undefined) continue;
      const operator = readXmlAttr(cm[0], "operator");
      conditions.push({
        ...(operator ? { operator } : {}),
        value: decodeXml(val),
      });
    }
    columns.push({
      colId,
      ...(values.length > 0 ? { values } : {}),
      ...(conditions.length > 0 ? { conditions } : {}),
    });
  }
  return { ref: ref.trim().toUpperCase(), columns };
}

/** 解析显式自定义行高（仅 customHeight 才视为固定行高，排除 Excel 缓存的自动行高 ht） */
function parseCustomRowHeights(sheetXml: string): Set<number> {
  const rows = new Set<number>();
  for (const match of sheetXml.matchAll(/<row\b([^>]*?)\/?>/g)) {
    const tag = `<row ${match[1] ?? ""}>`;
    const custom = readXmlAttr(tag, "customHeight");
    if (custom !== "1" && custom !== "true") continue;
    const rowIndex = Number(readXmlAttr(tag, "r"));
    if (Number.isInteger(rowIndex) && rowIndex > 0) rows.add(rowIndex - 1);
  }
  return rows;
}

function parseOutline(sheetXml: string): XlsxSheetOutline | undefined {
  const rows = new Map<number, number>();
  for (const match of sheetXml.matchAll(/<row\b([^>]*?)\/?>/g)) {
    const tag = `<row ${match[1] ?? ""}>`;
    const rowIndex = Number(readXmlAttr(tag, "r"));
    const level = Number(readXmlAttr(tag, "outlineLevel"));
    if (!Number.isInteger(rowIndex) || rowIndex <= 0) continue;
    if (Number.isInteger(level) && level > 0) {
      rows.set(rowIndex - 1, level);
    }
  }
  const cols = new Map<number, number>();
  for (const match of sheetXml.matchAll(/<col\b([^>]*?)\/?>/g)) {
    const tag = `<col ${match[1] ?? ""}>`;
    const level = Number(readXmlAttr(tag, "outlineLevel"));
    if (!Number.isInteger(level) || level <= 0) continue;
    const minRaw = Number(readXmlAttr(tag, "min") ?? 1);
    const maxRaw = Number(readXmlAttr(tag, "max") ?? minRaw);
    const min = Math.max(1, Number.isFinite(minRaw) ? Math.floor(minRaw) : 1);
    const max = Math.min(
      1024,
      Number.isFinite(maxRaw) ? Math.floor(maxRaw) : min,
    );
    for (let col = min; col <= max; col += 1) {
      cols.set(col - 1, level);
    }
  }
  return rows.size > 0 || cols.size > 0 ? { rows, cols } : undefined;
}

function parsePrintAreas(workbookXml: string | undefined): Map<number, string> {
  const map = new Map<number, string>();
  if (!workbookXml) return map;
  for (const match of workbookXml.matchAll(
    /<definedName\b([^>]*)>([\s\S]*?)<\/definedName>/g,
  )) {
    const tag = `<definedName ${match[1] ?? ""}>`;
    if ((readXmlAttr(tag, "name") ?? "") !== "_xlnm.Print_Area") continue;
    const localRaw = readXmlAttr(tag, "localSheetId");
    const localSheetId = localRaw !== undefined ? Number(localRaw) : NaN;
    if (!Number.isInteger(localSheetId) || localSheetId < 0) continue;
    const rawValue = decodeXml(match[2] ?? "").trim();
    if (!rawValue) continue;
    const firstArea = rawValue.split(",")[0]?.trim() ?? "";
    const bang = firstArea.lastIndexOf("!");
    const refPart = (bang >= 0 ? firstArea.slice(bang + 1) : firstArea)
      .replace(/\$/g, "")
      .trim();
    if (refPart) map.set(localSheetId, refPart.toUpperCase());
  }
  return map;
}

function parsePrintSetup(
  sheetXml: string,
  printArea: string | undefined,
): XlsxPrintSetup | undefined {
  const setup: XlsxPrintSetup = {};
  const setupTag = /<pageSetup\b[^>]*>/.exec(sheetXml)?.[0];
  if (setupTag) {
    const orientation = readXmlAttr(setupTag, "orientation");
    if (orientation === "portrait" || orientation === "landscape") {
      setup.orientation = orientation;
    }
    const paperRaw = readXmlAttr(setupTag, "paperSize");
    const paperSize = paperRaw !== undefined ? Number(paperRaw) : NaN;
    if (Number.isInteger(paperSize) && paperSize > 0) {
      setup.paperSize = paperSize;
    }
    const scaleRaw = readXmlAttr(setupTag, "scale");
    const scale = scaleRaw !== undefined ? Number(scaleRaw) : NaN;
    if (Number.isFinite(scale) && scale > 0 && Math.round(scale) !== 100) {
      setup.scale = Math.round(scale);
    }
    const fitWidthRaw = readXmlAttr(setupTag, "fitToWidth");
    const fitWidth = fitWidthRaw !== undefined ? Number(fitWidthRaw) : NaN;
    if (Number.isInteger(fitWidth) && fitWidth > 0) {
      setup.fitToWidth = fitWidth;
    }
    const fitHeightRaw = readXmlAttr(setupTag, "fitToHeight");
    const fitHeight = fitHeightRaw !== undefined ? Number(fitHeightRaw) : NaN;
    if (Number.isInteger(fitHeight) && fitHeight > 0) {
      setup.fitToHeight = fitHeight;
    }
  }
  if (printArea) setup.printArea = printArea;
  return Object.keys(setup).length > 0 ? setup : undefined;
}

/** 解析各工作表批注、超链接、网格线开关、自动筛选、分组层级与打印设置 */
export function extractXlsxSheetAnnotations(
  data: ArrayBuffer | Uint8Array,
): Map<string, XlsxSheetAnnotations> {
  const result = new Map<string, XlsxSheetAnnotations>();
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
          /^xl\/comments\d*\.xml$/.test(name)
        );
      },
    });
    const files = new Map<string, Uint8Array>();
    for (const [name, content] of Object.entries(extracted)) {
      files.set(name.toLowerCase(), content);
    }
    const getFile = (path: string) => files.get(path.toLowerCase());
    const targets = parseSheetTargets(getFile);
    const workbookBytes = getFile("xl/workbook.xml");
    const printAreas = parsePrintAreas(
      workbookBytes ? strFromU8(workbookBytes) : undefined,
    );
    const commentCache = new Map<string, Map<string, XlsxCellComment>>();
    let sheetOrder = 0;
    for (const [sheetName, sheetPath] of targets) {
      const currentSheetOrder = sheetOrder;
      sheetOrder += 1;
      const sheetBytes = getFile(sheetPath);
      if (!sheetBytes) continue;
      const sheetXml = strFromU8(sheetBytes);
      const fileBase = sheetPath.split("/").pop() ?? "";
      const relsPath = `xl/worksheets/_rels/${fileBase}.rels`;
      const relsBytes = getFile(relsPath);
      const relsXml = relsBytes ? strFromU8(relsBytes) : undefined;
      const rels = parseRelationships(relsXml);
      const hyperlinks = parseHyperlinks(sheetXml, rels);
      let comments = new Map<string, XlsxCellComment>();
      if (relsXml) {
        for (const match of relsXml.matchAll(/<Relationship\b[^>]*>/g)) {
          const type = readXmlAttr(match[0], "Type") ?? "";
          const target = readXmlAttr(match[0], "Target");
          if (!type.endsWith("/comments") || !target) continue;
          const commentPath = resolvePath("xl/worksheets", target);
          if (!commentCache.has(commentPath)) {
            const commentBytes = getFile(commentPath);
            commentCache.set(
              commentPath,
              commentBytes
                ? parseComments(strFromU8(commentBytes))
                : new Map(),
            );
          }
          comments = commentCache.get(commentPath)!;
          break;
        }
      }
      let showGridLines: boolean | undefined;
      const sheetViewTag = /<sheetView\b[^>]*>/.exec(sheetXml)?.[0];
      if (sheetViewTag) {
        const raw = readXmlAttr(sheetViewTag, "showGridLines");
        if (raw === "0" || raw === "false") showGridLines = false;
      }
      const autoFilter = parseAutoFilter(sheetXml);
      const outline = parseOutline(sheetXml);
      const customRowHeights = parseCustomRowHeights(sheetXml);
      const printSetup = parsePrintSetup(
        sheetXml,
        printAreas.get(currentSheetOrder),
      );
      result.set(sheetName, {
        comments,
        hyperlinks,
        customRowHeights,
        ...(showGridLines === false ? { showGridLines } : {}),
        ...(autoFilter ? { autoFilter } : {}),
        ...(outline ? { outline } : {}),
        ...(printSetup ? { printSetup } : {}),
      });
    }
  } catch {
    // @ignore-catch — 批注/超链接解析失败不阻断表格预览
    return result;
  }
  return result;
}
