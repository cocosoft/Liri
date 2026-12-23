/**
 * xlsxFormula — 轻量公式求值器：为无缓存结果的公式按常用函数子集计算并写回工作簿，
 * 不引入外部依赖；跨表引用支持，不支持函数/循环引用保持未解析并由预览告警。
 */
import * as XLSX from "xlsx";

type Scalar = number | string | boolean | null;

interface RangeRef {
  kind: "range";
  sheet: string;
  r1: number;
  c1: number;
  r2: number;
  c2: number;
}

type ArgValue = Scalar | RangeRef;

type AstNode =
  | { kind: "number"; value: number }
  | { kind: "string"; value: string }
  | { kind: "boolean"; value: boolean }
  | { kind: "ref"; ref: Omit<RangeRef, "kind"> }
  | { kind: "unary"; op: "+" | "-" | "%"; arg: AstNode }
  | { kind: "binary"; op: string; left: AstNode; right: AstNode }
  | { kind: "call"; name: string; args: AstNode[] };

interface Token {
  type: "number" | "string" | "ref" | "ident" | "op" | "lparen" | "rparen" | "comma" | "eof";
  value: string;
}

export class XlsxFormulaError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "XlsxFormulaError";
  }
}

const MAX_RANGE_CELLS = 200_000;

function isRange(value: ArgValue): value is RangeRef {
  return typeof value === "object" && value !== null && value.kind === "range";
}

function decodeCellRef(text: string): { r: number; c: number } {
  const match = /^\$?([A-Za-z]{1,3})\$?(\d+)$/.exec(text.trim());
  if (!match) throw new XlsxFormulaError(`Bad ref ${text}`);
  const row = Number(match[2]);
  if (!Number.isInteger(row) || row < 1) {
    throw new XlsxFormulaError(`Bad ref ${text}`);
  }
  let col = 0;
  for (const ch of match[1]!.toUpperCase()) {
    col = col * 26 + (ch.charCodeAt(0) - 64);
  }
  return { r: row - 1, c: col - 1 };
}

function parseRef(raw: string): Omit<RangeRef, "kind"> {
  let sheet = "";
  let body = raw;
  const bang = raw.lastIndexOf("!");
  if (bang >= 0) {
    sheet = raw.slice(0, bang);
    body = raw.slice(bang + 1);
  }
  const parts = body.split(":");
  if (parts.length > 2) throw new XlsxFormulaError(`Bad ref ${raw}`);
  const start = decodeCellRef(parts[0]!);
  const end = parts[1] ? decodeCellRef(parts[1]!) : start;
  return {
    sheet,
    r1: Math.min(start.r, end.r),
    c1: Math.min(start.c, end.c),
    r2: Math.max(start.r, end.r),
    c2: Math.max(start.c, end.c),
  };
}

function tokenize(formula: string): Token[] {
  const trimmed = formula.trim();
  const source = trimmed.startsWith("=") ? trimmed.slice(1) : trimmed;
  const tokens: Token[] = [];
  let i = 0;
  while (i < source.length) {
    const ch = source[i]!;
    if (/\s/.test(ch)) {
      i += 1;
      continue;
    }
    if (ch === '"') {
      let j = i + 1;
      let text = "";
      let closed = false;
      while (j < source.length) {
        if (source[j] === '"') {
          if (source[j + 1] === '"') {
            text += '"';
            j += 2;
            continue;
          }
          j += 1;
          closed = true;
          break;
        }
        text += source[j];
        j += 1;
      }
      if (!closed) throw new XlsxFormulaError("Unclosed string");
      tokens.push({ type: "string", value: text });
      i = j;
      continue;
    }
    if (ch === "'") {
      const match = /^'((?:[^']|'')+)'!(\$?[A-Za-z]{1,3}\$?\d+(?::\$?[A-Za-z]{1,3}\$?\d+)?)/.exec(
        source.slice(i),
      );
      if (!match) throw new XlsxFormulaError("Bad quoted sheet reference");
      tokens.push({
        type: "ref",
        value: `${match[1]!.replace(/''/g, "'")}!${match[2]!}`,
      });
      i += match[0].length;
      continue;
    }
    const rest = source.slice(i);
    const sheetRef =
      /^([^!()+\-*/^&=<>,'"\s]+)!(\$?[A-Za-z]{1,3}\$?\d+(?::\$?[A-Za-z]{1,3}\$?\d+)?)/.exec(
        rest,
      );
    if (sheetRef) {
      tokens.push({
        type: "ref",
        value: `${sheetRef[1]!}!${sheetRef[2]!}`,
      });
      i += sheetRef[0].length;
      continue;
    }
    const num = /^(?:\d+(?:\.\d*)?|\.\d+)(?:[eE][+-]?\d+)?/.exec(
      source.slice(i),
    );
    if (num) {
      tokens.push({ type: "number", value: num[0] });
      i += num[0].length;
      continue;
    }
    if (/[A-Za-z_$]/.test(ch)) {
      const refRange =
        /^(\$?[A-Za-z]{1,3}\$?\d+)(?::(\$?[A-Za-z]{1,3}\$?\d+))?/.exec(rest);
      if (refRange) {
        const nextChar = source[i + refRange[0].length] ?? "";
        if (!/[A-Za-z0-9_$!(]/.test(nextChar)) {
          tokens.push({ type: "ref", value: refRange[0] });
          i += refRange[0].length;
          continue;
        }
      }
      const ident = /^[A-Za-z_][\w.]*/.exec(rest);
      if (ident) {
        tokens.push({ type: "ident", value: ident[0] });
        i += ident[0].length;
        continue;
      }
    }
    const two = source.slice(i, i + 2);
    if (two === "<=" || two === ">=" || two === "<>") {
      tokens.push({ type: "op", value: two });
      i += 2;
      continue;
    }
    if ("+-*/^&=<>%".includes(ch)) {
      tokens.push({ type: "op", value: ch });
      i += 1;
      continue;
    }
    if (ch === "(") {
      tokens.push({ type: "lparen", value: ch });
      i += 1;
      continue;
    }
    if (ch === ")") {
      tokens.push({ type: "rparen", value: ch });
      i += 1;
      continue;
    }
    if (ch === "," || ch === ";") {
      tokens.push({ type: "comma", value: "," });
      i += 1;
      continue;
    }
    throw new XlsxFormulaError(`Unexpected character ${ch}`);
  }
  tokens.push({ type: "eof", value: "" });
  return tokens;
}

class FormulaParser {
  private pos = 0;

  constructor(private readonly tokens: Token[]) {}

  parse(): AstNode {
    const node = this.parseComparison();
    if (this.peek().type !== "eof") {
      throw new XlsxFormulaError("Unexpected trailing token");
    }
    return node;
  }

  private peek(): Token {
    return this.tokens[this.pos]!;
  }

  private next(): Token {
    const token = this.tokens[this.pos]!;
    this.pos += 1;
    return token;
  }

  private isCompareOp(value: string): boolean {
    return (
      value === "=" ||
      value === "<>" ||
      value === "<" ||
      value === ">" ||
      value === "<=" ||
      value === ">="
    );
  }

  private parseComparison(): AstNode {
    let left = this.parseConcat();
    while (this.peek().type === "op" && this.isCompareOp(this.peek().value)) {
      const op = this.next().value;
      const right = this.parseConcat();
      left = { kind: "binary", op, left, right };
    }
    return left;
  }

  private parseConcat(): AstNode {
    let left = this.parseAdditive();
    while (this.peek().type === "op" && this.peek().value === "&") {
      const op = this.next().value;
      const right = this.parseAdditive();
      left = { kind: "binary", op, left, right };
    }
    return left;
  }

  private parseAdditive(): AstNode {
    let left = this.parseMultiplicative();
    while (
      this.peek().type === "op" &&
      (this.peek().value === "+" || this.peek().value === "-")
    ) {
      const op = this.next().value;
      const right = this.parseMultiplicative();
      left = { kind: "binary", op, left, right };
    }
    return left;
  }

  private parseMultiplicative(): AstNode {
    let left = this.parsePower();
    while (
      this.peek().type === "op" &&
      (this.peek().value === "*" || this.peek().value === "/")
    ) {
      const op = this.next().value;
      const right = this.parsePower();
      left = { kind: "binary", op, left, right };
    }
    return left;
  }

  private parsePower(): AstNode {
    const left = this.parseUnary();
    if (this.peek().type === "op" && this.peek().value === "^") {
      const op = this.next().value;
      const right = this.parsePower();
      return { kind: "binary", op, left, right };
    }
    return left;
  }

  private parseUnary(): AstNode {
    if (
      this.peek().type === "op" &&
      (this.peek().value === "+" || this.peek().value === "-")
    ) {
      const op = this.next().value as "+" | "-";
      return { kind: "unary", op, arg: this.parseUnary() };
    }
    return this.parsePostfix();
  }

  private parsePostfix(): AstNode {
    let node = this.parsePrimary();
    while (this.peek().type === "op" && this.peek().value === "%") {
      this.next();
      node = { kind: "unary", op: "%", arg: node };
    }
    return node;
  }

  private parsePrimary(): AstNode {
    const token = this.next();
    if (token.type === "number") {
      const value = Number(token.value);
      if (!Number.isFinite(value)) throw new XlsxFormulaError("Bad number");
      return { kind: "number", value };
    }
    if (token.type === "string") {
      return { kind: "string", value: token.value };
    }
    if (token.type === "ref") {
      return { kind: "ref", ref: parseRef(token.value) };
    }
    if (token.type === "ident") {
      const upper = token.value.toUpperCase();
      if (this.peek().type === "lparen") {
        this.next();
        const args: AstNode[] = [];
        if (this.peek().type !== "rparen") {
          args.push(this.parseComparison());
          while (this.peek().type === "comma") {
            this.next();
            args.push(this.parseComparison());
          }
        }
        const close = this.next();
        if (close.type !== "rparen") {
          throw new XlsxFormulaError("Missing closing parenthesis");
        }
        const name = upper.startsWith("_XLFN.")
          ? upper.slice(6)
          : upper;
        return { kind: "call", name, args };
      }
      if (upper === "TRUE") return { kind: "boolean", value: true };
      if (upper === "FALSE") return { kind: "boolean", value: false };
      throw new XlsxFormulaError(`Unsupported name ${token.value}`);
    }
    if (token.type === "lparen") {
      const node = this.parseComparison();
      const close = this.next();
      if (close.type !== "rparen") {
        throw new XlsxFormulaError("Missing closing parenthesis");
      }
      return node;
    }
    throw new XlsxFormulaError("Unexpected token");
  }
}

function parseFormula(formula: string): AstNode {
  return new FormulaParser(tokenize(formula)).parse();
}

function normalizeCell(cell: XLSX.CellObject): Scalar {
  const t = cell.t;
  const v = cell.v;
  if (v === undefined || v === null) return null;
  if (t === "n") return typeof v === "number" && Number.isFinite(v) ? v : null;
  if (t === "b") return Boolean(v);
  if (t === "s") return String(v);
  if (t === "e") throw new XlsxFormulaError("Cell has an invalid value");
  if (typeof v === "number") return Number.isFinite(v) ? v : null;
  if (typeof v === "boolean") return v;
  if (typeof v === "string") return v;
  return null;
}

function toNumber(value: Scalar): number {
  if (value === null || value === "") return 0;
  if (typeof value === "number") {
    if (!Number.isFinite(value)) throw new XlsxFormulaError("Bad number");
    return value;
  }
  if (typeof value === "boolean") return value ? 1 : 0;
  const num = Number(value.trim());
  if (!Number.isFinite(num)) throw new XlsxFormulaError("Text not numeric");
  return num;
}

function toText(value: Scalar): string {
  if (value === null) return "";
  if (typeof value === "boolean") return value ? "TRUE" : "FALSE";
  if (typeof value === "number") return String(value);
  return value;
}

function isTruthy(value: Scalar): boolean {
  if (value === null) return false;
  if (typeof value === "boolean") return value;
  if (typeof value === "number") return value !== 0;
  return value.length > 0;
}

function compareValues(left: Scalar, right: Scalar): number {
  let a: Scalar = left;
  let b: Scalar = right;
  if (a === null || a === "") {
    a = typeof b === "number" ? 0 : typeof b === "boolean" ? false : "";
  }
  if (b === null || b === "") {
    b = typeof a === "number" ? 0 : typeof a === "boolean" ? false : "";
  }
  if (typeof a === "number" && typeof b === "number") {
    return a === b ? 0 : a < b ? -1 : 1;
  }
  if (typeof a === "boolean" && typeof b === "boolean") {
    return a === b ? 0 : a ? 1 : -1;
  }
  if (typeof a === "number" && typeof b !== "number") return -1;
  if (typeof a !== "number" && typeof b === "number") return 1;
  const aText = toText(a).toLowerCase();
  const bText = toText(b).toLowerCase();
  return aText === bText ? 0 : aText < bText ? -1 : 1;
}

function applyBinary(op: string, left: Scalar, right: Scalar): Scalar {
  if (op === "&") return toText(left) + toText(right);
  if (
    op === "=" ||
    op === "<>" ||
    op === "<" ||
    op === ">" ||
    op === "<=" ||
    op === ">="
  ) {
    const cmp = compareValues(left, right);
    if (op === "=") return cmp === 0;
    if (op === "<>") return cmp !== 0;
    if (op === "<") return cmp < 0;
    if (op === ">") return cmp > 0;
    if (op === "<=") return cmp <= 0;
    return cmp >= 0;
  }
  const a = toNumber(left);
  const b = toNumber(right);
  if (op === "+") return a + b;
  if (op === "-") return a - b;
  if (op === "*") return a * b;
  if (op === "/") {
    if (b === 0) throw new XlsxFormulaError("Division by zero");
    return a / b;
  }
  if (op === "^") return Math.pow(a, b);
  throw new XlsxFormulaError(`Unsupported operator ${op}`);
}

function roundTo(value: number, digits: number, mode: "round" | "up" | "down"): number {
  const factor = Math.pow(10, digits);
  const scaled = Math.abs(value) * factor;
  let rounded: number;
  if (mode === "up") rounded = Math.ceil(scaled - 1e-9);
  else if (mode === "down") rounded = Math.floor(scaled + 1e-9);
  else rounded = Math.round(scaled);
  return (Math.sign(value) * rounded) / factor;
}

class FormulaEvaluator {
  private readonly cache = new Map<string, Scalar>();
  private readonly visiting = new Set<string>();
  private readonly astCache = new Map<string, AstNode>();

  constructor(private readonly workbook: XLSX.WorkBook) {}

  private resolveSheet(name: string): string {
    if (!name) return "";
    if (this.workbook.Sheets[name]) return name;
    const lower = name.toLowerCase();
    const found = this.workbook.SheetNames.find(
      (candidate) => candidate.toLowerCase() === lower,
    );
    if (!found) throw new XlsxFormulaError(`Sheet not found: ${name}`);
    return found;
  }

  evaluateCell(sheetName: string, addr: string): Scalar {
    const key = `${sheetName}!${addr}`;
    if (this.cache.has(key)) return this.cache.get(key)!;
    const worksheet = this.workbook.Sheets[sheetName];
    if (!worksheet) throw new XlsxFormulaError(`Sheet not found: ${sheetName}`);
    const cell = worksheet[addr] as XLSX.CellObject | undefined;
    if (!cell) return null;
    const hasFormula = typeof cell.f === "string" && cell.f.trim() !== "";
    const missing =
      cell.t === "z" || cell.v === undefined || cell.v === null;
    if (!hasFormula || !missing) {
      const value = normalizeCell(cell);
      this.cache.set(key, value);
      return value;
    }
    if (this.visiting.has(key)) {
      throw new XlsxFormulaError("Circular reference");
    }
    this.visiting.add(key);
    try {
      const formula = cell.f!;
      let ast = this.astCache.get(formula);
      if (!ast) {
        ast = parseFormula(formula);
        this.astCache.set(formula, ast);
      }
      const value = this.toScalar(this.evaluate(ast, sheetName), sheetName);
      this.cache.set(key, value);
      return value;
    } finally {
      this.visiting.delete(key);
    }
  }

  private getCellScalar(sheetName: string, r: number, c: number): Scalar {
    const addr = XLSX.utils.encode_cell({ r, c });
    return this.evaluateCell(sheetName, addr);
  }

  private toScalar(value: ArgValue, sheetName: string): Scalar {
    if (!isRange(value)) return value;
    if (value.r1 === value.r2 && value.c1 === value.c2) {
      const targetSheet = value.sheet
        ? this.resolveSheet(value.sheet)
        : sheetName;
      return this.getCellScalar(targetSheet, value.r1, value.c1);
    }
    throw new XlsxFormulaError("Range not allowed in scalar context");
  }

  private evaluate(node: AstNode, sheetName: string): ArgValue {
    switch (node.kind) {
      case "number":
      case "string":
      case "boolean":
        return node.value;
      case "ref":
        return {
          kind: "range",
          sheet: node.ref.sheet
            ? this.resolveSheet(node.ref.sheet)
            : sheetName,
          r1: node.ref.r1,
          c1: node.ref.c1,
          r2: node.ref.r2,
          c2: node.ref.c2,
        };
      case "unary": {
        const value = toNumber(
          this.toScalar(this.evaluate(node.arg, sheetName), sheetName),
        );
        if (node.op === "+") return value;
        if (node.op === "-") return -value;
        return value / 100;
      }
      case "binary": {
        const left = this.toScalar(
          this.evaluate(node.left, sheetName),
          sheetName,
        );
        const right = this.toScalar(
          this.evaluate(node.right, sheetName),
          sheetName,
        );
        return applyBinary(node.op, left, right);
      }
      case "call":
        return this.evaluateCall(node.name, node.args, sheetName);
    }
  }

  private flattenValues(args: AstNode[], sheetName: string): Scalar[] {
    const values: Scalar[] = [];
    const visit = (value: ArgValue) => {
      if (!isRange(value)) {
        values.push(value);
        return;
      }
      const total =
        (value.r2 - value.r1 + 1) * (value.c2 - value.c1 + 1);
      if (total > MAX_RANGE_CELLS || values.length + total > MAX_RANGE_CELLS) {
        throw new XlsxFormulaError("Range too large");
      }
      for (let r = value.r1; r <= value.r2; r += 1) {
        for (let c = value.c1; c <= value.c2; c += 1) {
          values.push(this.getCellScalar(value.sheet, r, c));
        }
      }
    };
    for (const arg of args) {
      visit(this.evaluate(arg, sheetName));
    }
    return values;
  }

  private numericArgs(args: AstNode[], sheetName: string): number[] {
    const result: number[] = [];
    for (const value of this.flattenValues(args, sheetName)) {
      if (typeof value === "number" && Number.isFinite(value)) {
        result.push(value);
      }
    }
    return result;
  }

  private scalarArg(
    args: AstNode[],
    index: number,
    sheetName: string,
  ): Scalar {
    const node = args[index];
    if (!node) throw new XlsxFormulaError("Missing argument");
    return this.toScalar(this.evaluate(node, sheetName), sheetName);
  }

  private numberArg(args: AstNode[], index: number, sheetName: string): number {
    return toNumber(this.scalarArg(args, index, sheetName));
  }

  private textArg(args: AstNode[], index: number, sheetName: string): string {
    return toText(this.scalarArg(args, index, sheetName));
  }

  private evaluateCall(
    name: string,
    args: AstNode[],
    sheetName: string,
  ): ArgValue {
    switch (name) {
      case "IF": {
        if (args.length < 2) throw new XlsxFormulaError("IF needs arguments");
        const condition = this.scalarArg(args, 0, sheetName);
        if (isTruthy(condition)) return this.evaluate(args[1]!, sheetName);
        if (args[2]) return this.evaluate(args[2]!, sheetName);
        return false;
      }
      case "IFERROR": {
        if (args.length < 2) {
          throw new XlsxFormulaError("IFERROR needs arguments");
        }
        try {
          return this.evaluate(args[0]!, sheetName);
        } catch (err) {
          if (err instanceof XlsxFormulaError) {
            return this.evaluate(args[1]!, sheetName);
          }
          throw err;
        }
      }
      case "AND": {
        if (args.length === 0) throw new XlsxFormulaError("AND needs arguments");
        for (const arg of args) {
          if (!isTruthy(this.toScalar(this.evaluate(arg, sheetName), sheetName))) {
            return false;
          }
        }
        return true;
      }
      case "OR": {
        if (args.length === 0) throw new XlsxFormulaError("OR needs arguments");
        for (const arg of args) {
          if (isTruthy(this.toScalar(this.evaluate(arg, sheetName), sheetName))) {
            return true;
          }
        }
        return false;
      }
      case "NOT":
        return !isTruthy(this.scalarArg(args, 0, sheetName));
      case "SUM":
        return this.numericArgs(args, sheetName).reduce((sum, v) => sum + v, 0);
      case "AVERAGE": {
        const nums = this.numericArgs(args, sheetName);
        if (nums.length === 0) throw new XlsxFormulaError("Average of no numbers");
        return nums.reduce((sum, v) => sum + v, 0) / nums.length;
      }
      case "COUNT":
        return this.numericArgs(args, sheetName).length;
      case "COUNTA":
        return this.flattenValues(args, sheetName).filter(
          (value) => value !== null && value !== "",
        ).length;
      case "MAX": {
        const nums = this.numericArgs(args, sheetName);
        return nums.length > 0 ? Math.max(...nums) : 0;
      }
      case "MIN": {
        const nums = this.numericArgs(args, sheetName);
        return nums.length > 0 ? Math.min(...nums) : 0;
      }
      case "ABS":
        return Math.abs(this.numberArg(args, 0, sheetName));
      case "INT":
        return Math.floor(this.numberArg(args, 0, sheetName));
      case "SQRT": {
        const value = this.numberArg(args, 0, sheetName);
        if (value < 0) throw new XlsxFormulaError("Negative square root");
        return Math.sqrt(value);
      }
      case "MOD": {
        const a = this.numberArg(args, 0, sheetName);
        const b = this.numberArg(args, 1, sheetName);
        if (b === 0) throw new XlsxFormulaError("Division by zero");
        return a - b * Math.floor(a / b);
      }
      case "POWER":
        return Math.pow(
          this.numberArg(args, 0, sheetName),
          this.numberArg(args, 1, sheetName),
        );
      case "ROUND":
      case "ROUNDUP":
      case "ROUNDDOWN": {
        const value = this.numberArg(args, 0, sheetName);
        const digits = args[1] ? this.numberArg(args, 1, sheetName) : 0;
        const mode =
          name === "ROUNDUP" ? "up" : name === "ROUNDDOWN" ? "down" : "round";
        return roundTo(value, Math.trunc(digits), mode);
      }
      case "LEN":
        return this.textArg(args, 0, sheetName).length;
      case "UPPER":
        return this.textArg(args, 0, sheetName).toUpperCase();
      case "LOWER":
        return this.textArg(args, 0, sheetName).toLowerCase();
      case "TRIM":
        return this.textArg(args, 0, sheetName)
          .trim()
          .replace(/\s+/g, " ");
      case "LEFT": {
        const text = this.textArg(args, 0, sheetName);
        const count = args[1] ? Math.max(0, Math.trunc(this.numberArg(args, 1, sheetName))) : 1;
        return text.slice(0, count);
      }
      case "RIGHT": {
        const text = this.textArg(args, 0, sheetName);
        const count = args[1] ? Math.max(0, Math.trunc(this.numberArg(args, 1, sheetName))) : 1;
        return count === 0 ? "" : text.slice(-count);
      }
      case "MID": {
        const text = this.textArg(args, 0, sheetName);
        const start = Math.max(1, Math.trunc(this.numberArg(args, 1, sheetName)));
        const count = Math.max(0, Math.trunc(this.numberArg(args, 2, sheetName)));
        return text.slice(start - 1, start - 1 + count);
      }
      case "CONCATENATE":
      case "CONCAT":
        return args.map((_, index) => this.textArg(args, index, sheetName)).join("");
      default:
        throw new XlsxFormulaError(`Unsupported function ${name}`);
    }
  }
}

function writeCellValue(cell: XLSX.CellObject, value: Scalar): void {
  const normalized: Scalar = value === null ? 0 : value;
  if (typeof normalized === "number") {
    cell.t = "n";
    cell.v = normalized;
  } else if (typeof normalized === "boolean") {
    cell.t = "b";
    cell.v = normalized;
  } else {
    cell.t = "s";
    cell.v = normalized;
  }
  delete cell.w;
}

export interface XlsxFormulaEvaluationResult {
  evaluatedCount: number;
  unresolvedCount: number;
}

/** 为工作簿中所有无缓存结果的公式求值并写回（失败保持原样，由预览告警） */
export function evaluateXlsxMissingFormulas(
  workbook: XLSX.WorkBook,
): XlsxFormulaEvaluationResult {
  const evaluator = new FormulaEvaluator(workbook);
  let evaluatedCount = 0;
  let unresolvedCount = 0;
  for (const sheetName of workbook.SheetNames) {
    const worksheet = workbook.Sheets[sheetName];
    if (!worksheet) continue;
    for (const addr of Object.keys(worksheet)) {
      if (addr.startsWith("!")) continue;
      const cell = worksheet[addr] as XLSX.CellObject | undefined;
      if (!cell || typeof cell.f !== "string" || cell.f.trim() === "") {
        continue;
      }
      const missing =
        cell.t === "z" || cell.v === undefined || cell.v === null;
      if (!missing) continue;
      try {
        const value = evaluator.evaluateCell(sheetName, addr);
        writeCellValue(cell, value);
        evaluatedCount += 1;
      } catch {
        // @ignore-catch — 不支持的函数/循环引用保持未解析，交由预览告警
        unresolvedCount += 1;
      }
    }
  }
  return { evaluatedCount, unresolvedCount };
}
