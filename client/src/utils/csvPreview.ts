/**
 * CSV / TSV 表格预览解析工具
 */

export type DelimitedDelimiter = "," | "\t";

export type DelimitedParseIssueReason =
  | "unterminated-quote"
  | "unexpected-character-after-quote"
  | "quote-in-unquoted-field";

export interface DelimitedParseIssue {
  reason: DelimitedParseIssueReason;
  /** 出错位置行号（1 起） */
  line: number;
  /** 出错位置列号（1 起） */
  column: number;
}

export interface DelimitedParseResult {
  /** 尽力解析出的行（存在 issue 时仍返回，供调用方决定是否展示） */
  rows: string[][];
  /** 首个引号格式问题；格式合法时为 null */
  issue: DelimitedParseIssue | null;
}

/** 根据文件名判断是否可按表格预览（.csv → 逗号，.tsv → 制表符） */
export function detectDelimitedDelimiter(
  fileName: string,
): DelimitedDelimiter | null {
  const lower = fileName.toLowerCase();
  if (lower.endsWith(".csv")) return ",";
  if (lower.endsWith(".tsv")) return "\t";
  return null;
}

/**
 * 解析分隔文本并记录引号格式问题。
 * 支持双引号包裹字段、字段内换行、双引号转义（""）以及 UTF-8 BOM。
 * 引号未闭合、闭合引号后出现多余字符、未加引号字段中出现引号都会记录 issue，
 * 避免静默丢弃或错位数据。
 */
export function parseDelimitedTextWithIssues(
  input: string,
  delimiter: DelimitedDelimiter,
): DelimitedParseResult {
  const text = input.charCodeAt(0) === 0xfeff ? input.slice(1) : input;
  const rows: string[][] = [];
  let row: string[] = [];
  let field = "";
  let inQuotes = false;
  let afterQuote = false;
  let line = 1;
  let column = 1;
  let issue: DelimitedParseIssue | null = null;
  let quoteStart = { line: 1, column: 1 };

  const recordIssue = (
    reason: DelimitedParseIssueReason,
    atLine = line,
    atColumn = column,
  ) => {
    if (!issue) issue = { reason, line: atLine, column: atColumn };
  };
  const advance = (ch: string, next: string | undefined) => {
    if (ch === "\n") {
      line += 1;
      column = 1;
    } else if (ch === "\r") {
      if (next !== "\n") {
        line += 1;
        column = 1;
      }
    } else {
      column += 1;
    }
  };

  for (let i = 0; i < text.length; i++) {
    const ch = text[i]!;
    const next = text[i + 1];
    if (inQuotes) {
      if (ch === '"') {
        if (next === '"') {
          field += '"';
          advance(ch, next);
          advance(next!, undefined);
          i += 1;
          continue;
        }
        inQuotes = false;
        afterQuote = true;
        advance(ch, next);
        continue;
      }
      field += ch;
      advance(ch, next);
      continue;
    }
    if (afterQuote) {
      if (ch === delimiter) {
        row.push(field);
        field = "";
        afterQuote = false;
        advance(ch, next);
        continue;
      }
      if (ch === "\n" || ch === "\r") {
        row.push(field);
        field = "";
        afterQuote = false;
        rows.push(row);
        row = [];
        if (ch === "\r" && next === "\n") {
          advance(ch, next);
          advance(next, undefined);
          i += 1;
        } else {
          advance(ch, next);
        }
        continue;
      }
      recordIssue("unexpected-character-after-quote");
      afterQuote = false;
      field += ch;
      advance(ch, next);
      continue;
    }
    if (ch === '"') {
      if (field === "") {
        inQuotes = true;
        quoteStart = { line, column };
        advance(ch, next);
        continue;
      }
      recordIssue("quote-in-unquoted-field");
      field += ch;
      advance(ch, next);
      continue;
    }
    if (ch === delimiter) {
      row.push(field);
      field = "";
      advance(ch, next);
      continue;
    }
    if (ch === "\n" || ch === "\r") {
      row.push(field);
      field = "";
      rows.push(row);
      row = [];
      if (ch === "\r" && next === "\n") {
        advance(ch, next);
        advance(next, undefined);
        i += 1;
      } else {
        advance(ch, next);
      }
      continue;
    }
    field += ch;
    advance(ch, next);
  }
  if (inQuotes) {
    recordIssue("unterminated-quote", quoteStart.line, quoteStart.column);
  }
  if (field !== "" || row.length > 0 || afterQuote) {
    row.push(field);
    rows.push(row);
  }
  // 去掉文末换行产生的空行
  while (
    rows.length > 0 &&
    rows[rows.length - 1]!.every((cell) => cell === "")
  ) {
    rows.pop();
  }
  return { rows, issue };
}

/** 解析分隔文本为二维数组（忽略格式问题，仅取尽力解析结果） */
export function parseDelimitedText(
  input: string,
  delimiter: DelimitedDelimiter,
): string[][] {
  return parseDelimitedTextWithIssues(input, delimiter).rows;
}
