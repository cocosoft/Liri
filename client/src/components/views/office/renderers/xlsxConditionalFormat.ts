/**
 * Excel 条件格式解析与求值（预览用）。
 *
 * 解析 sheet XML 的 conditionalFormatting/cfRule + styles.xml dxfs，支持：
 * cellIs / containsText 系列 / expression（基础公式）/ duplicateValues / uniqueValues /
 * top10 / aboveAverage / colorScale / dataBar / iconSet。
 * 公式求值仅覆盖常用比较、算术与函数（AND/OR/NOT/IS/ABS/LEN/ROUND/MOD/IF/ROW/COLUMN），
 * 跨表引用与复杂函数不参与匹配（按未命中处理）。
 */
import { strFromU8, unzipSync } from "fflate";
import {
  createXlsxColorTools,
  parseSheetTargets,
  type XlsxColorTools,
} from "./xlsxStyles";

export interface XlsxCfStyle {
  fill?: string;
  color?: string;
  bold?: boolean;
  italic?: boolean;
  underline?: boolean;
  strike?: boolean;
}

export interface XlsxCfColorStop {
  type: string;
  value?: string;
  color?: string;
}

export interface XlsxCfColorScale {
  cfvo: XlsxCfColorStop[];
  colors: string[];
}

export interface XlsxCfDataBar {
  cfvo: XlsxCfColorStop[];
  color: string;
  showValue: boolean;
}

export interface XlsxCfIconSet {
  iconSet: string;
  cfvo: XlsxCfColorStop[];
  showValue: boolean;
  reverse?: boolean;
}

export interface XlsxCfRule {
  type: string;
  operator?: string;
  text?: string;
  priority: number;
  stopIfTrue?: boolean;
  dxfId?: number;
  formulas: string[];
  dxf?: XlsxCfStyle;
  colorScale?: XlsxCfColorScale;
  dataBar?: XlsxCfDataBar;
  iconSet?: XlsxCfIconSet;
  rank?: number;
  percent?: boolean;
  bottom?: boolean;
  aboveAverage?: boolean;
  equalAverage?: boolean;
}

export interface XlsxCfBlock {
  sqref: string;
  rules: XlsxCfRule[];
}

export interface XlsxCfCellResult {
  fill?: string;
  color?: string;
  bold?: boolean;
  italic?: boolean;
  underline?: boolean;
  strike?: boolean;
  dataBar?: { ratio: number; color: string; startRatio?: number };
  icon?: string;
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

function parseDxfs(stylesXml: string, tools: XlsxColorTools): XlsxCfStyle[] {
  const block = /<dxfs\b[^>]*>([\s\S]*?)<\/dxfs>/.exec(stylesXml)?.[1] ?? "";
  const defs: XlsxCfStyle[] = [];
  const re = /<dxf(?:\s[^>]*)?(?:\/>|>([\s\S]*?)<\/dxf>)/g;
  let match: RegExpExecArray | null;
  while ((match = re.exec(block)) !== null) {
    const body = match[1] ?? "";
    const style: XlsxCfStyle = {};
    const fontBody = /<font\b[^>]*>([\s\S]*?)<\/font>/.exec(body)?.[1];
    if (fontBody) {
      if (/<b(?:\s|\/|>)/.test(fontBody)) style.bold = true;
      if (/<i(?:\s|\/|>)/.test(fontBody)) style.italic = true;
      if (/<u(?:\s|\/|>)/.test(fontBody)) style.underline = true;
      if (/<strike(?:\s|\/|>)/.test(fontBody)) style.strike = true;
      const color = tools.colorIn(fontBody);
      if (color) style.color = color;
    }
    const fillBody = /<fill\b[^>]*>([\s\S]*?)<\/fill>/.exec(body)?.[1];
    if (fillBody) {
      const fill = tools.fillIn(fillBody);
      if (fill) style.fill = fill;
    }
    defs.push(style);
  }
  return defs;
}

function parseCfvos(body: string): XlsxCfColorStop[] {
  const stops: XlsxCfColorStop[] = [];
  const re = /<cfvo\b([^>]*?)(?:\/>|>([\s\S]*?)<\/cfvo>)/g;
  let match: RegExpExecArray | null;
  while ((match = re.exec(body)) !== null) {
    const tag = `<cfvo ${match[1] ?? ""}>`;
    const type = readXmlAttr(tag, "type") ?? "min";
    const val = readXmlAttr(tag, "val");
    const textVal = match[2] !== undefined ? decodeXml(match[2]).trim() : undefined;
    const value = val ?? textVal;
    stops.push({ type, ...(value !== undefined && value !== "" ? { value } : {}) });
  }
  return stops;
}

function parseCfRules(
  inner: string,
  dxfs: XlsxCfStyle[],
  tools: XlsxColorTools,
): XlsxCfRule[] {
  const rules: XlsxCfRule[] = [];
  const re = /<cfRule\b([^>]*?)(?:\/>|>([\s\S]*?)<\/cfRule>)/g;
  let match: RegExpExecArray | null;
  let order = 0;
  while ((match = re.exec(inner)) !== null) {
    const tag = `<cfRule ${match[1] ?? ""}>`;
    const body = match[2] ?? "";
    const type = readXmlAttr(tag, "type");
    if (!type) continue;
    order += 1;
    const priorityRaw = Number(readXmlAttr(tag, "priority"));
    const dxfIdRaw = readXmlAttr(tag, "dxfId");
    const dxfId =
      dxfIdRaw !== undefined && Number.isInteger(Number(dxfIdRaw))
        ? Number(dxfIdRaw)
        : undefined;
    const rule: XlsxCfRule = {
      type,
      priority: Number.isFinite(priorityRaw) ? priorityRaw : order,
      formulas: Array.from(body.matchAll(/<formula>([\s\S]*?)<\/formula>/g)).map(
        (m) => decodeXml(m[1] ?? "").trim(),
      ),
    };
    const operator = readXmlAttr(tag, "operator");
    if (operator) rule.operator = operator;
    const text = readXmlAttr(tag, "text");
    if (text !== undefined) rule.text = decodeXml(text);
    if (
      readXmlAttr(tag, "stopIfTrue") === "1" ||
      readXmlAttr(tag, "stopIfTrue") === "true"
    ) {
      rule.stopIfTrue = true;
    }
    if (dxfId !== undefined) {
      rule.dxfId = dxfId;
      rule.dxf = dxfs[dxfId];
    }
    const rankRaw = Number(readXmlAttr(tag, "rank"));
    if (Number.isFinite(rankRaw)) rule.rank = rankRaw;
    if (readXmlAttr(tag, "percent") === "1") rule.percent = true;
    if (readXmlAttr(tag, "bottom") === "1") rule.bottom = true;
    const aboveRaw = readXmlAttr(tag, "aboveAverage");
    if (aboveRaw !== undefined) {
      rule.aboveAverage = aboveRaw !== "0" && aboveRaw !== "false";
    }
    if (readXmlAttr(tag, "equalAverage") === "1") rule.equalAverage = true;

    if (type === "colorScale") {
      const scaleBody =
        /<colorScale\b[^>]*>([\s\S]*?)<\/colorScale>/.exec(body)?.[1] ?? "";
      const colors = Array.from(scaleBody.matchAll(/<color\b[^>]*>/g))
        .map((m) => tools.colorIn(m[0]))
        .filter((color): color is string => Boolean(color));
      const cfvo = parseCfvos(scaleBody);
      if (cfvo.length >= 2 && colors.length >= 2) {
        rule.colorScale = { cfvo, colors };
      }
    } else if (type === "dataBar") {
      const barBody =
        /<dataBar\b[^>]*?>([\s\S]*?)<\/dataBar>/.exec(body)?.[1] ?? "";
      const openTag =
        /<dataBar\b[^>]*?>/.exec(body)?.[0] ?? "";
      const cfvo = parseCfvos(barBody);
      const colorTag = /<color\b[^>]*>/.exec(barBody)?.[0];
      const color = colorTag ? tools.colorIn(colorTag) : undefined;
      if (cfvo.length >= 2) {
        rule.dataBar = {
          cfvo,
          color: color ?? "#638EC6",
          showValue:
            readXmlAttr(openTag, "showValue") !== "0" &&
            readXmlAttr(openTag, "showValue") !== "false",
        };
      }
    } else if (type === "iconSet") {
      const iconMatch =
        /<iconSet\b([^>]*?)(?:\/>|>([\s\S]*?)<\/iconSet>)/.exec(body);
      if (iconMatch) {
        const openTag = `<iconSet ${iconMatch[1] ?? ""}>`;
        const cfvo = parseCfvos(iconMatch[2] ?? "");
        rule.iconSet = {
          iconSet: readXmlAttr(openTag, "iconSet") ?? "3TrafficLights1",
          cfvo,
          showValue:
            readXmlAttr(openTag, "showValue") !== "0" &&
            readXmlAttr(openTag, "showValue") !== "false",
          reverse:
            readXmlAttr(openTag, "reverse") === "1" ||
            readXmlAttr(openTag, "reverse") === "true",
        };
      }
    }
    rules.push(rule);
  }
  return rules;
}

/** 解析各工作表条件格式块（工作表名 → 条件格式块列表） */
export function extractXlsxConditionalFormats(
  data: ArrayBuffer | Uint8Array,
): Map<string, XlsxCfBlock[]> {
  const result = new Map<string, XlsxCfBlock[]>();
  try {
    const bytes = data instanceof Uint8Array ? data : new Uint8Array(data);
    const extracted = unzipSync(bytes, {
      filter: (file) => {
        const name = file.name.toLowerCase();
        return (
          name === "xl/workbook.xml" ||
          name === "xl/_rels/workbook.xml.rels" ||
          name === "xl/styles.xml" ||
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
    const stylesBytes = getFile("xl/styles.xml");
    const stylesXml = stylesBytes ? strFromU8(stylesBytes) : "";
    const themeEntry = [...files.entries()].find(([name]) =>
      /^xl\/theme\/theme\d+\.xml$/.test(name),
    );
    const tools = createXlsxColorTools(
      stylesXml,
      themeEntry ? strFromU8(themeEntry[1]) : undefined,
    );
    const dxfs = parseDxfs(stylesXml, tools);
    const targets = parseSheetTargets(getFile);
    for (const [sheetName, sheetPath] of targets) {
      const sheetBytes = getFile(sheetPath);
      if (!sheetBytes) continue;
      const sheetXml = strFromU8(sheetBytes);
      if (!/<conditionalFormatting\b/.test(sheetXml)) continue;
      const blocks: XlsxCfBlock[] = [];
      const blockRe =
        /<conditionalFormatting\b([^>]*)>([\s\S]*?)<\/conditionalFormatting>/g;
      let match: RegExpExecArray | null;
      while ((match = blockRe.exec(sheetXml)) !== null) {
        const openTag = `<conditionalFormatting ${match[1] ?? ""}>`;
        const sqref = readXmlAttr(openTag, "sqref");
        if (!sqref) continue;
        const rules = parseCfRules(match[2] ?? "", dxfs, tools);
        if (rules.length > 0) blocks.push({ sqref, rules });
      }
      if (blocks.length > 0) result.set(sheetName, blocks);
    }
  } catch {
    // @ignore-catch — 条件格式解析失败不阻断表格预览
    return result;
  }
  return result;
}

/* -------------------------------- 求值 -------------------------------- */

interface CfRange {
  r1: number;
  c1: number;
  r2: number;
  c2: number;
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

function parseSqref(sqref: string): CfRange[] {
  const ranges: CfRange[] = [];
  for (const part of sqref.trim().split(/\s+/)) {
    if (!part) continue;
    const [startRaw, endRaw] = part.split(":");
    const start = parseCellRef(startRaw ?? "");
    if (!start) continue;
    const end = endRaw ? parseCellRef(endRaw) : start;
    if (!end) continue;
    ranges.push({
      r1: Math.min(start.row, end.row),
      c1: Math.min(start.col, end.col),
      r2: Math.max(start.row, end.row),
      c2: Math.max(start.col, end.col),
    });
  }
  return ranges;
}

interface CfView {
  startRow: number;
  startCol: number;
  rowCount: number;
  colCount: number;
}

type CfValue = number | string | boolean | undefined;

interface FormulaCtx {
  row: number;
  col: number;
  anchorRow: number;
  anchorCol: number;
  getValue: (row: number, col: number) => CfValue;
}

interface Token {
  kind: "num" | "str" | "ref" | "ident" | "op" | "lparen" | "rparen" | "comma";
  value: string;
}

function tokenize(expr: string): Token[] {
  const tokens: Token[] = [];
  let i = 0;
  while (i < expr.length) {
    const ch = expr[i]!;
    if (/\s/.test(ch)) {
      i += 1;
      continue;
    }
    if (ch === '"') {
      let end = i + 1;
      let text = "";
      while (end < expr.length) {
        if (expr[end] === '"') {
          if (expr[end + 1] === '"') {
            text += '"';
            end += 2;
            continue;
          }
          break;
        }
        text += expr[end];
        end += 1;
      }
      tokens.push({ kind: "str", value: text });
      i = end + 1;
      continue;
    }
    if (/[0-9.]/.test(ch)) {
      const m = /^\d+(?:\.\d+)?|^\.\d+/.exec(expr.slice(i));
      if (m) {
        tokens.push({ kind: "num", value: m[0] });
        i += m[0].length;
        continue;
      }
    }
    if (/[A-Za-z_$]/.test(ch)) {
      const m = /^(\$?[A-Za-z]{1,3}\$?\d+)|^[A-Za-z_][A-Za-z0-9_.]*/.exec(
        expr.slice(i),
      );
      if (m) {
        const value = m[0];
        const isRef = /^\$?[A-Za-z]{1,3}\$?\d+$/.test(value);
        tokens.push({ kind: isRef ? "ref" : "ident", value });
        i += value.length;
        continue;
      }
    }
    const two = expr.slice(i, i + 2);
    if (["<=", ">=", "<>", "=="].includes(two)) {
      tokens.push({ kind: "op", value: two === "==" ? "=" : two });
      i += 2;
      continue;
    }
    if ("+-*/&=<>".includes(ch)) {
      tokens.push({ kind: "op", value: ch });
      i += 1;
      continue;
    }
    if (ch === "(") {
      tokens.push({ kind: "lparen", value: ch });
      i += 1;
      continue;
    }
    if (ch === ")") {
      tokens.push({ kind: "rparen", value: ch });
      i += 1;
      continue;
    }
    if (ch === ",") {
      tokens.push({ kind: "comma", value: ch });
      i += 1;
      continue;
    }
    // 不支持的字符（如区域引用冒号、百分号）直接中止
    throw new Error("unsupported token");
  }
  return tokens;
}

function toNumber(value: CfValue): number | undefined {
  if (typeof value === "number" && Number.isFinite(value)) return value;
  if (typeof value === "boolean") return value ? 1 : 0;
  if (typeof value === "string") {
    const trimmed = value.trim();
    if (trimmed === "") return undefined;
    const n = Number(trimmed);
    return Number.isFinite(n) ? n : undefined;
  }
  return undefined;
}

function toBool(value: CfValue): boolean {
  if (typeof value === "boolean") return value;
  if (typeof value === "number") return value !== 0;
  if (typeof value === "string") {
    const upper = value.trim().toUpperCase();
    if (upper === "TRUE") return true;
    if (upper === "FALSE" || upper === "") return false;
    return true;
  }
  return false;
}

function compareValues(left: CfValue, right: CfValue, op: string): boolean {
  const ln = toNumber(left);
  const rn = toNumber(right);
  const bothNumeric = ln !== undefined && rn !== undefined;
  const l = bothNumeric ? ln : String(left ?? "").toLowerCase();
  const r = bothNumeric ? rn : String(right ?? "").toLowerCase();
  switch (op) {
    case "=":
      return l === r;
    case "<>":
      return l !== r;
    case ">":
      return l > r;
    case ">=":
      return l >= r;
    case "<":
      return l < r;
    case "<=":
      return l <= r;
    default:
      return false;
  }
}

class FormulaParser {
  private pos = 0;

  constructor(
    private readonly tokens: Token[],
    private readonly ctx: FormulaCtx,
  ) {}

  private peek(): Token | undefined {
    return this.tokens[this.pos];
  }

  private next(): Token | undefined {
    const token = this.tokens[this.pos];
    this.pos += 1;
    return token;
  }

  parse(): CfValue {
    const value = this.parseComparison();
    if (this.pos < this.tokens.length) throw new Error("trailing tokens");
    return value;
  }

  private parseComparison(): CfValue {
    let left = this.parseConcat();
    for (;;) {
      const token = this.peek();
      if (
        token &&
        token.kind === "op" &&
        ["=", "<>", ">", ">=", "<", "<="].includes(token.value)
      ) {
        this.next();
        const right = this.parseConcat();
        left = compareValues(left, right, token.value);
        continue;
      }
      return left;
    }
  }

  private parseConcat(): CfValue {
    let left = this.parseAdditive();
    while (this.peek()?.kind === "op" && this.peek()?.value === "&") {
      this.next();
      const right = this.parseAdditive();
      left = `${left ?? ""}${right ?? ""}`;
    }
    return left;
  }

  private parseAdditive(): CfValue {
    let left = this.parseMultiplicative();
    for (;;) {
      const token = this.peek();
      if (token?.kind === "op" && (token.value === "+" || token.value === "-")) {
        this.next();
        const right = this.parseMultiplicative();
        const ln = toNumber(left);
        const rn = toNumber(right);
        if (ln === undefined || rn === undefined) {
          left = undefined;
          continue;
        }
        left = token.value === "+" ? ln + rn : ln - rn;
        continue;
      }
      return left;
    }
  }

  private parseMultiplicative(): CfValue {
    let left = this.parseUnary();
    for (;;) {
      const token = this.peek();
      if (token?.kind === "op" && (token.value === "*" || token.value === "/")) {
        this.next();
        const right = this.parseUnary();
        const ln = toNumber(left);
        const rn = toNumber(right);
        if (ln === undefined || rn === undefined) {
          left = undefined;
          continue;
        }
        left = token.value === "*" ? ln * rn : rn === 0 ? undefined : ln / rn;
        continue;
      }
      return left;
    }
  }

  private parseUnary(): CfValue {
    const token = this.peek();
    if (token?.kind === "op" && token.value === "-") {
      this.next();
      const value = toNumber(this.parseUnary());
      return value === undefined ? undefined : -value;
    }
    if (token?.kind === "op" && token.value === "+") {
      this.next();
      return this.parseUnary();
    }
    return this.parsePrimary();
  }

  private parseArgs(): CfValue[] {
    const args: CfValue[] = [];
    const open = this.next();
    if (open?.kind !== "lparen") throw new Error("expected (");
    if (this.peek()?.kind === "rparen") {
      this.next();
      return args;
    }
    for (;;) {
      args.push(this.parseComparison());
      const token = this.next();
      if (token?.kind === "rparen") return args;
      if (token?.kind !== "comma") throw new Error("expected , or )");
    }
  }

  private resolveRef(raw: string): CfValue {
    const m = /^(\$?)([A-Za-z]{1,3})(\$?)(\d+)$/.exec(raw);
    if (!m) return undefined;
    let col = 0;
    for (const ch of m[2]!.toUpperCase()) {
      col = col * 26 + (ch.charCodeAt(0) - 64);
    }
    const baseCol = col - 1;
    const baseRow = Number(m[4]) - 1;
    const targetCol = m[1]
      ? baseCol
      : baseCol + (this.ctx.col - this.ctx.anchorCol);
    const targetRow = m[3]
      ? baseRow
      : baseRow + (this.ctx.row - this.ctx.anchorRow);
    return this.ctx.getValue(targetRow, targetCol);
  }

  private parsePrimary(): CfValue {
    const token = this.next();
    if (!token) throw new Error("unexpected end");
    if (token.kind === "num") return Number(token.value);
    if (token.kind === "str") return token.value;
    if (token.kind === "ref") return this.resolveRef(token.value);
    if (token.kind === "lparen") {
      const value = this.parseComparison();
      const close = this.next();
      if (close?.kind !== "rparen") throw new Error("expected )");
      return value;
    }
    if (token.kind === "ident") {
      const name = token.value.toUpperCase();
      if (name === "TRUE") return true;
      if (name === "FALSE") return false;
      if (this.peek()?.kind === "lparen") {
        const args = this.parseArgs();
        return this.callFunction(name, args);
      }
      return undefined;
    }
    throw new Error("unexpected token");
  }

  private callFunction(name: string, args: CfValue[]): CfValue {
    switch (name) {
      case "AND":
        return args.every((arg) => toBool(arg));
      case "OR":
        return args.some((arg) => toBool(arg));
      case "NOT":
        return !toBool(args[0]);
      case "ISBLANK":
        return args[0] === undefined || args[0] === "";
      case "ISNUMBER":
        return typeof args[0] === "number" && Number.isFinite(args[0]);
      case "ISTEXT":
        return typeof args[0] === "string" && args[0] !== "";
      case "ABS": {
        const n = toNumber(args[0]);
        return n === undefined ? undefined : Math.abs(n);
      }
      case "LEN":
        return String(args[0] ?? "").length;
      case "ROUND": {
        const n = toNumber(args[0]);
        const digits = Math.trunc(toNumber(args[1]) ?? 0);
        if (n === undefined) return undefined;
        const factor = 10 ** digits;
        return Math.round(n * factor) / factor;
      }
      case "MOD": {
        const n = toNumber(args[0]);
        const d = toNumber(args[1]);
        if (n === undefined || d === undefined || d === 0) return undefined;
        return n - d * Math.floor(n / d);
      }
      case "IF":
        return toBool(args[0]) ? args[1] : args[2];
      case "ROW":
        return this.ctx.row + 1;
      case "COLUMN":
        return this.ctx.col + 1;
      default:
        return undefined;
    }
  }
}

function evalFormula(expr: string, ctx: FormulaCtx): CfValue {
  const cleaned = expr.trim().replace(/^=/, "");
  if (!cleaned) return undefined;
  try {
    return new FormulaParser(tokenize(cleaned), ctx).parse();
  } catch {
    // @ignore-catch — 不支持的公式按未命中处理
    return undefined;
  }
}

function resolveCfvo(
  stop: XlsxCfColorStop,
  min: number,
  max: number,
  sortedValues: number[],
): number | undefined {
  switch (stop.type) {
    case "min":
      return min;
    case "max":
      return max;
    case "num":
    case "formula": {
      const n = Number(stop.value);
      return Number.isFinite(n) ? n : undefined;
    }
    case "percent": {
      const p = Number(stop.value);
      return Number.isFinite(p) ? min + ((max - min) * p) / 100 : undefined;
    }
    case "percentile": {
      const p = Number(stop.value);
      if (!Number.isFinite(p) || sortedValues.length === 0) return undefined;
      const clamped = Math.max(0, Math.min(100, p));
      const rank = (clamped / 100) * (sortedValues.length - 1);
      const low = Math.floor(rank);
      const high = Math.ceil(rank);
      const lv = sortedValues[low]!;
      const hv = sortedValues[high]!;
      return lv + (hv - lv) * (rank - low);
    }
    default:
      return undefined;
  }
}

function hexToRgb(hex: string): [number, number, number] | null {
  const clean = hex.replace(/^#/, "");
  if (!/^[0-9a-fA-F]{6}$/.test(clean)) return null;
  return [
    parseInt(clean.slice(0, 2), 16),
    parseInt(clean.slice(2, 4), 16),
    parseInt(clean.slice(4, 6), 16),
  ];
}

function mixColor(a: string, b: string, t: number): string {
  const ca = hexToRgb(a) ?? [255, 255, 255];
  const cb = hexToRgb(b) ?? [255, 255, 255];
  const ratio = Math.max(0, Math.min(1, t));
  const channel = (i: number) =>
    Math.round(ca[i]! + (cb[i]! - ca[i]!) * ratio)
      .toString(16)
      .padStart(2, "0");
  return `#${channel(0)}${channel(1)}${channel(2)}`.toUpperCase();
}

/** 依 cfvo 阈值（而非等距 0/50/100%）在色阶节点之间插值 */
function colorScaleColor(
  scale: XlsxCfColorScale,
  value: number,
  min: number,
  max: number,
  sortedValues: number[],
): string {
  const colors = scale.colors;
  if (colors.length === 0) return "#FFFFFF";
  if (colors.length === 1) return colors[0]!;
  const thresholdAt = (index: number, fallback: number): number => {
    const stop = scale.cfvo[index];
    if (!stop) return fallback;
    return resolveCfvo(stop, min, max, sortedValues) ?? fallback;
  };
  if (colors.length === 2) {
    const t0 = thresholdAt(0, min);
    const t1 = thresholdAt(1, max);
    const ratio = t1 > t0 ? (value - t0) / (t1 - t0) : 0;
    return mixColor(colors[0]!, colors[1]!, ratio);
  }
  const t0 = thresholdAt(0, min);
  const t1 = thresholdAt(1, min + (max - min) / 2);
  const t2 = thresholdAt(2, max);
  if (value <= t1) {
    const ratio = t1 > t0 ? (value - t0) / (t1 - t0) : 0;
    return mixColor(colors[0]!, colors[1]!, ratio);
  }
  const ratio = t2 > t1 ? (value - t1) / (t2 - t1) : 1;
  return mixColor(colors[1]!, colors[2]!, ratio);
}

const ICON_SETS: Record<string, string[]> = {
  "3Arrows": ["▼", "▶", "▲"],
  "3ArrowsGray": ["▼", "▶", "▲"],
  "3TrafficLights1": ["○", "◐", "●"],
  "3TrafficLights2": ["○", "◐", "●"],
  "3Signs": ["✗", "!", "✓"],
  "3Symbols": ["✗", "!", "✓"],
  "3Symbols2": ["✗", "!", "✓"],
  "3Flags": ["▼", "▶", "▲"],
  "4Arrows": ["▼", "◀", "▶", "▲"],
  "4ArrowsGray": ["▼", "◀", "▶", "▲"],
  "4RedToBlack": ["■", "■", "■", "■"],
  "4Rating": ["○", "◔", "◑", "●"],
  "4TrafficLights": ["○", "◐", "◑", "●"],
  "5Arrows": ["▼", "◀", "▶", "▲", "▲"],
  "5ArrowsGray": ["▼", "◀", "▶", "▲", "▲"],
  "5Rating": ["○", "◔", "◐", "◑", "●"],
  "5Quarters": ["○", "◔", "◑", "◕", "●"],
};

function iconFor(
  iconSet: XlsxCfIconSet,
  value: number,
  min: number,
  max: number,
  sortedValues: number[],
): string | undefined {
  const symbols = ICON_SETS[iconSet.iconSet] ?? ICON_SETS["3TrafficLights1"]!;
  const count = symbols.length;
  const stops = iconSet.cfvo.length >= 2
    ? iconSet.cfvo
    : [
        { type: "percent", value: "0" },
        ...Array.from({ length: count - 1 }, (_, i) => ({
          type: "percent",
          value: String(Math.round(((i + 1) * 100) / count)),
        })),
      ];
  const thresholds = stops
    .map((stop) => resolveCfvo(stop, min, max, sortedValues))
    .filter((v): v is number => v !== undefined);
  let index = 0;
  for (let i = 1; i < thresholds.length; i += 1) {
    if (value >= thresholds[i]!) index = i;
  }
  if (iconSet.reverse) index = count - 1 - index;
  return symbols[Math.min(count - 1, Math.max(0, index))];
}

interface FlatRule {
  range: CfRange;
  rule: XlsxCfRule;
}

interface Aggregates {
  numbers: number[];
  sorted: number[];
  min: number;
  max: number;
  duplicateKeys?: Set<string>;
  topBoundary?: number;
  average?: number;
}

function collectAggregates(entry: FlatRule, view: CfView, getCellValue: (row: number, col: number) => number | undefined, getCellText: (row: number, col: number) => string): Aggregates {
  const r1 = Math.max(entry.range.r1, view.startRow);
  const c1 = Math.max(entry.range.c1, view.startCol);
  const r2 = Math.min(entry.range.r2, view.startRow + view.rowCount - 1);
  const c2 = Math.min(entry.range.c2, view.startCol + view.colCount - 1);
  const numbers: number[] = [];
  const keyCounts = new Map<string, number>();
  const type = entry.rule.type;
  const needsKeys = type === "duplicateValues" || type === "uniqueValues";
  for (let r = r1; r <= r2; r += 1) {
    for (let c = c1; c <= c2; c += 1) {
      const value = getCellValue(r, c);
      if (value !== undefined) numbers.push(value);
      if (needsKeys) {
        const text = getCellText(r, c);
        if (text !== "") keyCounts.set(text, (keyCounts.get(text) ?? 0) + 1);
      }
    }
  }
  const sorted = numbers.slice().sort((a, b) => a - b);
  const min = sorted[0] ?? 0;
  const max = sorted[sorted.length - 1] ?? 0;
  const agg: Aggregates = { numbers, sorted, min, max };
  if (needsKeys) {
    const keys = new Set<string>();
    const wantDup = type === "duplicateValues";
    for (const [key, count] of keyCounts) {
      if (wantDup ? count > 1 : count === 1) keys.add(key);
    }
    agg.duplicateKeys = keys;
  }
  if (type === "top10" && numbers.length > 0) {
    const rank = entry.rule.rank ?? 10;
    const count = entry.rule.percent
      ? Math.max(1, Math.ceil((numbers.length * rank) / 100))
      : Math.min(numbers.length, Math.max(1, rank));
    agg.topBoundary = entry.rule.bottom
      ? sorted[count - 1]
      : sorted[sorted.length - count];
  }
  if (type === "aboveAverage" && numbers.length > 0) {
    agg.average = numbers.reduce((sum, n) => sum + n, 0) / numbers.length;
  }
  return agg;
}

function matchRule(
  entry: FlatRule,
  row: number,
  col: number,
  agg: Aggregates,
  getValue: (row: number, col: number) => CfValue,
  getCellValue: (row: number, col: number) => number | undefined,
  getCellText: (row: number, col: number) => string,
): boolean {
  const rule = entry.rule;
  const value = getCellValue(row, col);
  const text = getCellText(row, col);
  const formulaCtx: FormulaCtx = {
    row,
    col,
    anchorRow: entry.range.r1,
    anchorCol: entry.range.c1,
    getValue,
  };
  switch (rule.type) {
    case "cellIs": {
      const left = value;
      const right = evalFormula(rule.formulas[0] ?? "", formulaCtx);
      switch (rule.operator) {
        case "greaterThan":
          return compareValues(left, right, ">");
        case "greaterThanOrEqual":
          return compareValues(left, right, ">=");
        case "lessThan":
          return compareValues(left, right, "<");
        case "lessThanOrEqual":
          return compareValues(left, right, "<=");
        case "equal":
          return compareValues(left, right, "=");
        case "notEqual":
          return compareValues(left, right, "<>");
        case "between": {
          const upper = evalFormula(rule.formulas[1] ?? "", formulaCtx);
          return compareValues(left, right, ">=") && compareValues(left, upper, "<=");
        }
        case "notBetween": {
          const upper = evalFormula(rule.formulas[1] ?? "", formulaCtx);
          return compareValues(left, right, "<") || compareValues(left, upper, ">");
        }
        default:
          return false;
      }
    }
    case "expression": {
      const result = evalFormula(rule.formulas[0] ?? "", formulaCtx);
      return toBool(result);
    }
    case "containsText":
    case "notContainsText":
    case "beginsWith":
    case "endsWith": {
      const needle = (rule.text ?? "").toLowerCase();
      const haystack = text.toLowerCase();
      if (rule.type === "containsText") return haystack.includes(needle);
      if (rule.type === "notContainsText") return !haystack.includes(needle);
      if (rule.type === "beginsWith") return haystack.startsWith(needle);
      return haystack.endsWith(needle);
    }
    case "containsBlanks":
      return text === "";
    case "notContainsBlanks":
      return text !== "";
    case "duplicateValues":
      return agg.duplicateKeys?.has(text) ?? false;
    case "uniqueValues":
      return agg.duplicateKeys?.has(text) ?? false;
    case "top10": {
      if (value === undefined || agg.topBoundary === undefined) return false;
      return rule.bottom ? value <= agg.topBoundary : value >= agg.topBoundary;
    }
    case "aboveAverage": {
      if (value === undefined || agg.average === undefined) return false;
      const above = rule.aboveAverage !== false;
      const inclusive = rule.equalAverage === true;
      if (above) return inclusive ? value >= agg.average : value > agg.average;
      return inclusive ? value <= agg.average : value < agg.average;
    }
    default:
      return false;
  }
}

/** 计算工作簿指定视图范围内每个单元格的条件格式覆盖样式 */
export function computeXlsxConditionalFormats(
  blocks: readonly XlsxCfBlock[],
  getCellText: (absRow: number, absCol: number) => string,
  getCellValue: (absRow: number, absCol: number) => number | undefined,
  view: CfView,
): Map<string, XlsxCfCellResult> {
  const results = new Map<string, XlsxCfCellResult>();
  if (blocks.length === 0) return results;
  const flat: FlatRule[] = [];
  for (const block of blocks) {
    const ranges = parseSqref(block.sqref);
    for (const rule of block.rules) {
      for (const range of ranges) flat.push({ range, rule });
    }
  }
  flat.sort((a, b) => a.rule.priority - b.rule.priority);
  const stopped = new Set<string>();
  const viewR2 = view.startRow + view.rowCount - 1;
  const viewC2 = view.startCol + view.colCount - 1;
  const getValue = (row: number, col: number): CfValue => {
    const num = getCellValue(row, col);
    if (num !== undefined) return num;
    const text = getCellText(row, col);
    return text === "" ? undefined : text;
  };
  for (const entry of flat) {
    const r1 = Math.max(entry.range.r1, view.startRow);
    const c1 = Math.max(entry.range.c1, view.startCol);
    const r2 = Math.min(entry.range.r2, viewR2);
    const c2 = Math.min(entry.range.c2, viewC2);
    if (r1 > r2 || c1 > c2) continue;
    const type = entry.rule.type;
    const needsAgg = [
      "duplicateValues",
      "uniqueValues",
      "top10",
      "aboveAverage",
      "colorScale",
      "dataBar",
      "iconSet",
    ].includes(type);
    const agg = needsAgg
      ? collectAggregates(entry, view, getCellValue, getCellText)
      : undefined;
    for (let r = r1; r <= r2; r += 1) {
      for (let c = c1; c <= c2; c += 1) {
        const key = `${r - view.startRow}:${c - view.startCol}`;
        if (stopped.has(key)) continue;
        let result = results.get(key);
        if (!result) {
          result = {};
          results.set(key, result);
        }
        if (type === "colorScale" && entry.rule.colorScale && agg) {
          const value = getCellValue(r, c);
          if (value !== undefined && agg.max > agg.min) {
            if (!result.fill) {
              result.fill = colorScaleColor(
                entry.rule.colorScale,
                value,
                agg.min,
                agg.max,
                agg.sorted,
              );
            }
          }
          if (entry.rule.stopIfTrue) stopped.add(key);
          continue;
        }
        if (type === "dataBar" && entry.rule.dataBar && agg) {
          const value = getCellValue(r, c);
          const minStop = entry.rule.dataBar.cfvo[0];
          const maxStop = entry.rule.dataBar.cfvo[1];
          const min = minStop
            ? resolveCfvo(minStop, agg.min, agg.max, agg.sorted) ?? agg.min
            : agg.min;
          const max = maxStop
            ? resolveCfvo(maxStop, agg.min, agg.max, agg.sorted) ?? agg.max
            : agg.max;
          if (value !== undefined && !result.dataBar) {
            const span = max - min;
            if (span > 0 && min < 0 && max > 0) {
              // 混合正负值时以 0 为轴：负值条向左、正值条向右，避免负值被当成正长度条
              const zeroRatio = -min / span;
              if (value >= 0) {
                result.dataBar = {
                  ratio: Math.min(1 - zeroRatio, value / span),
                  startRatio: zeroRatio,
                  color: entry.rule.dataBar.color,
                };
              } else {
                const width = Math.min(zeroRatio, -value / span);
                result.dataBar = {
                  ratio: width,
                  startRatio: zeroRatio - width,
                  color: entry.rule.dataBar.color,
                };
              }
            } else if (span > 0 && max <= 0) {
              // 全负值区间：0 轴在右侧，条自右向左延伸（最负值最长，接近 0 的最短）
              const width = Math.max(0, Math.min(1, (max - value) / span));
              result.dataBar = {
                ratio: width,
                startRatio: 1 - width,
                color: entry.rule.dataBar.color,
              };
            } else {
              const ratio =
                span > 0 ? Math.max(0, Math.min(1, (value - min) / span)) : 0;
              result.dataBar = { ratio, color: entry.rule.dataBar.color };
            }
          }
          if (entry.rule.stopIfTrue) stopped.add(key);
          continue;
        }
        if (type === "iconSet" && entry.rule.iconSet && agg) {
          const value = getCellValue(r, c);
          if (value !== undefined && !result.icon) {
            result.icon = iconFor(
              entry.rule.iconSet,
              value,
              agg.min,
              agg.max,
              agg.sorted,
            );
          }
          if (entry.rule.stopIfTrue) stopped.add(key);
          continue;
        }
        if (!agg && !matchRule(entry, r, c, { numbers: [], sorted: [], min: 0, max: 0 }, getValue, getCellValue, getCellText)) {
          continue;
        }
        if (agg && !matchRule(entry, r, c, agg, getValue, getCellValue, getCellText)) {
          continue;
        }
        const dxf = entry.rule.dxf;
        if (dxf) {
          if (dxf.fill && !result.fill) result.fill = dxf.fill;
          if (dxf.color && !result.color) result.color = dxf.color;
          if (dxf.bold) result.bold = true;
          if (dxf.italic) result.italic = true;
          if (dxf.underline) result.underline = true;
          if (dxf.strike) result.strike = true;
        }
        if (entry.rule.stopIfTrue) stopped.add(key);
      }
    }
  }
  for (const [key, value] of results) {
    if (Object.keys(value).length === 0) results.delete(key);
  }
  return results;
}
