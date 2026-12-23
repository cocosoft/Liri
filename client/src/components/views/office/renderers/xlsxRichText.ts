/**
 * Excel 共享字符串富文本解析：读取 xl/sharedStrings.xml 的 `<si>` 内多段 `<r>` run，
 * 提取每段字体颜色/加粗/斜体/下划线/删除线/字号/字体名（普通纯文本返回空数组）。
 */
import { strFromU8, unzipSync } from "fflate";
import { createXlsxColorTools, parseSheetTargets } from "./xlsxStyles";

export interface XlsxRichTextRun {
  text: string;
  color?: string;
  bold?: boolean;
  italic?: boolean;
  underline?: boolean;
  strike?: boolean;
  fontSize?: number;
  fontFamily?: string;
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

function hasEnabledTag(xml: string, name: string): boolean {
  const tag = new RegExp(`<${name}\\b[^>]*>`).exec(xml)?.[0];
  if (!tag) return false;
  const val = readXmlAttr(tag, "val");
  return val !== "0" && val !== "false";
}

function parseRun(
  runBody: string,
  colorOf: (xml: string) => string | undefined,
): XlsxRichTextRun | null {
  const tMatch = /<t(?:\s[^>]*)?>([\s\S]*?)<\/t>/.exec(runBody);
  const text = decodeXml(tMatch?.[1] ?? "");
  if (!text) return null;
  const rPr = /<rPr\b[^>]*>([\s\S]*?)<\/rPr>/.exec(runBody)?.[1];
  if (!rPr) return { text };
  const run: XlsxRichTextRun = { text };
  if (hasEnabledTag(rPr, "b")) run.bold = true;
  if (hasEnabledTag(rPr, "i")) run.italic = true;
  if (hasEnabledTag(rPr, "u")) run.underline = true;
  if (hasEnabledTag(rPr, "strike")) run.strike = true;
  const color = colorOf(rPr);
  if (color) run.color = color;
  const szTag = /<sz\b[^>]*>/.exec(rPr)?.[0];
  const sz = szTag ? Number(readXmlAttr(szTag, "val")) : Number.NaN;
  if (Number.isFinite(sz) && sz > 0) run.fontSize = sz;
  const fontTag =
    /<rFont\b[^>]*>/.exec(rPr)?.[0] ?? /<name\b[^>]*>/.exec(rPr)?.[0];
  const fontFamily = fontTag ? readXmlAttr(fontTag, "val") : undefined;
  if (fontFamily) run.fontFamily = fontFamily;
  return run;
}

function parseSi(
  siBody: string,
  colorOf: (xml: string) => string | undefined,
): XlsxRichTextRun[] {
  const runs: XlsxRichTextRun[] = [];
  const runRe = /<r\b[^>]*>([\s\S]*?)<\/r>/g;
  let match: RegExpExecArray | null;
  while ((match = runRe.exec(siBody)) !== null) {
    const run = parseRun(match[1] ?? "", colorOf);
    if (run) runs.push(run);
  }
  return runs;
}

/** 是否含富文本格式（任一段带字体属性且整体 >0 段） */
function hasRichFormatting(runs: XlsxRichTextRun[]): boolean {
  return runs.some(
    (run) =>
      run.color !== undefined ||
      run.bold ||
      run.italic ||
      run.underline ||
      run.strike ||
      run.fontSize !== undefined ||
      run.fontFamily !== undefined,
  );
}

export interface XlsxRichTextBook {
  /** 共享字符串索引 → 富文本 run 列表（仅含格式的条目） */
  runs: Map<number, XlsxRichTextRun[]>;
  /** 工作表名 → （单元格地址大写 → 共享字符串索引） */
  sheetCells: Map<string, Map<string, number>>;
}

/** 解析共享字符串富文本与各表引用索引（SheetJS 会丢失共享字符串索引，需直接读 XML） */
export function extractXlsxRichText(
  data: ArrayBuffer | Uint8Array,
): XlsxRichTextBook {
  const runsMap = new Map<number, XlsxRichTextRun[]>();
  const sheetCells = new Map<string, Map<string, number>>();
  try {
    const bytes = data instanceof Uint8Array ? data : new Uint8Array(data);
    const extracted = unzipSync(bytes, {
      filter: (file) => {
        const name = file.name.toLowerCase();
        return (
          name === "xl/sharedstrings.xml" ||
          name === "xl/styles.xml" ||
          name === "xl/workbook.xml" ||
          name === "xl/_rels/workbook.xml.rels" ||
          /^xl\/theme\/theme\d+\.xml$/.test(name) ||
          /^xl\/worksheets\/sheet\d+\.xml$/.test(name)
        );
      },
    });
    const files = new Map<string, Uint8Array>();
    for (const [name, content] of Object.entries(extracted)) {
      files.set(name.toLowerCase(), content);
    }
    const getFile = (path: string) => files.get(path.toLowerCase());
    const shared = files.get("xl/sharedstrings.xml");
    if (!shared) return { runs: runsMap, sheetCells };
    const stylesBytes = files.get("xl/styles.xml");
    const stylesXml = stylesBytes ? strFromU8(stylesBytes) : "";
    const themeEntry = [...files.entries()].find(([name]) =>
      /^xl\/theme\/theme\d+\.xml$/.test(name),
    );
    const tools = createXlsxColorTools(
      stylesXml,
      themeEntry ? strFromU8(themeEntry[1]) : undefined,
    );
    const xml = strFromU8(shared);
    const siRe = /<si\b[^>]*>([\s\S]*?)<\/si>/g;
    let match: RegExpExecArray | null;
    let index = 0;
    while ((match = siRe.exec(xml)) !== null) {
      const runs = parseSi(match[1] ?? "", tools.colorIn);
      if (runs.length > 0 && hasRichFormatting(runs)) {
        runsMap.set(index, runs);
      }
      index += 1;
    }
    // 提取各工作表 t="s" 单元格的共享字符串索引
    const targets = parseSheetTargets(getFile);
    const cellRe = /<c\b([^>]*?)(?:\/>|>([\s\S]*?)<\/c>)/g;
    for (const [sheetName, sheetPath] of targets) {
      const sheetBytes = getFile(sheetPath);
      if (!sheetBytes) continue;
      const sheetXml = strFromU8(sheetBytes);
      const map = new Map<string, number>();
      cellRe.lastIndex = 0;
      let cellMatch: RegExpExecArray | null;
      while ((cellMatch = cellRe.exec(sheetXml)) !== null) {
        const tag = `<c ${cellMatch[1] ?? ""}>`;
        if (readXmlAttr(tag, "t") !== "s") continue;
        const ref = readXmlAttr(tag, "r");
        if (!ref) continue;
        const vMatch = /<v>\s*(\d+)\s*<\/v>/.exec(cellMatch[2] ?? "");
        if (!vMatch) continue;
        map.set(ref.toUpperCase(), Number(vMatch[1]));
      }
      if (map.size > 0) sheetCells.set(sheetName, map);
    }
  } catch {
    // @ignore-catch — 富文本解析失败时退化为普通文本显示
    return { runs: new Map(), sheetCells: new Map() };
  }
  return { runs: runsMap, sheetCells };
}

/** 仅取共享字符串富文本 run（兼容旧调用） */
export function extractXlsxRichTextRuns(
  data: ArrayBuffer | Uint8Array,
): Map<number, XlsxRichTextRun[]> {
  return extractXlsxRichText(data).runs;
}
