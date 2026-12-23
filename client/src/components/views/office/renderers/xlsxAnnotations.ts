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

export interface XlsxSheetAnnotations {
  comments: Map<string, XlsxCellComment>;
  hyperlinks: Map<string, XlsxCellHyperlink>;
  /** false 表示工作表关闭网格线（showGridLines="0"） */
  showGridLines?: boolean;
  /** 自动筛选区域与条件（只读展示，不实际过滤） */
  autoFilter?: XlsxAutoFilter;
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

/** 解析各工作表批注、超链接、网格线开关与自动筛选区域 */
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
    const commentCache = new Map<string, Map<string, XlsxCellComment>>();
    for (const [sheetName, sheetPath] of targets) {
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
      if (
        comments.size > 0 ||
        hyperlinks.size > 0 ||
        showGridLines === false ||
        autoFilter
      ) {
        result.set(sheetName, {
          comments,
          hyperlinks,
          ...(showGridLines === false ? { showGridLines } : {}),
          ...(autoFilter ? { autoFilter } : {}),
        });
      }
    }
  } catch {
    // @ignore-catch — 批注/超链接解析失败不阻断表格预览
    return result;
  }
  return result;
}
