/**
 * CSV / TSV 表格预览解析工具
 */

export type DelimitedDelimiter = "," | "\t";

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
 * 解析分隔文本为二维数组。
 * 支持双引号包裹字段、字段内换行、双引号转义（""）以及 UTF-8 BOM。
 */
export function parseDelimitedText(
  input: string,
  delimiter: DelimitedDelimiter,
): string[][] {
  const text = input.charCodeAt(0) === 0xfeff ? input.slice(1) : input;
  const rows: string[][] = [];
  let row: string[] = [];
  let field = "";
  let inQuotes = false;

  for (let i = 0; i < text.length; i++) {
    const ch = text[i];
    if (inQuotes) {
      if (ch === '"') {
        if (text[i + 1] === '"') {
          field += '"';
          i += 1;
        } else {
          inQuotes = false;
        }
      } else {
        field += ch;
      }
      continue;
    }
    if (ch === '"' && field === "") {
      inQuotes = true;
    } else if (ch === delimiter) {
      row.push(field);
      field = "";
    } else if (ch === "\n" || ch === "\r") {
      if (ch === "\r" && text[i + 1] === "\n") i += 1;
      row.push(field);
      field = "";
      rows.push(row);
      row = [];
    } else {
      field += ch;
    }
  }
  if (field !== "" || row.length > 0) {
    row.push(field);
    rows.push(row);
  }
  // 去掉文末换行产生的空行
  while (rows.length > 0 && rows[rows.length - 1].every((cell) => cell === "")) {
    rows.pop();
  }
  return rows;
}
