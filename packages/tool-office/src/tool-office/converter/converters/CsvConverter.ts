import { BaseConverter } from '../engine/BaseConverter';
import type { ConversionResult, ConversionContext } from '../engine/types';
import { getLogger } from '@openliri/infra/monitoring';
const logger = getLogger('tools:converter:csv');

export class CsvConverter extends BaseConverter {
  override readonly name = 'csv';
  override readonly supportedExtensions = ['.csv', '.tsv'];
  override readonly supportedMimeTypes = [
    'text/csv',
    'text/tab-separated-values',
  ];

  async convert(context: ConversionContext): Promise<ConversionResult> {
    const rawContent =
      typeof context.content === 'string'
        ? context.content
        : context.content.toString('utf-8');
    // 去 BOM（Excel 导出的 UTF-8 CSV 常带 \uFEFF）
    const content = rawContent.replace(/^\uFEFF/, '');

    const delimiter =
      context.fileInfo.extension === '.tsv'
        ? '\t'
        : this.detectDelimiter(content);
    const parsed = this.parseContent(content, delimiter);

    if (parsed.length === 0) {
      return { markdown: '*空表格*' };
    }

    const headers = parsed[0]!;
    const rows = parsed.slice(1);
    const escapedHeaders = headers.map((h) => this.escapeMarkdownCell(h));
    const escapedRows = rows.map((row) =>
      row.map((value) => this.escapeMarkdownCell(value))
    );
    const columnWidths = this.calculateColumnWidths(
      escapedHeaders,
      escapedRows
    );

    const md = this.toMarkdownTable(escapedHeaders, escapedRows, columnWidths);

    return { markdown: md };
  }

  /** 仅统计引号外的分隔符（第一行 / 首条记录即可判断） */
  private detectDelimiter(content: string): string {
    let inQuotes = false;
    let commaCount = 0;
    let tabCount = 0;
    let pipeCount = 0;

    for (let i = 0; i < content.length; i++) {
      const ch = content[i];
      if (ch === '"') {
        if (inQuotes && content[i + 1] === '"') {
          i++;
        } else {
          inQuotes = !inQuotes;
        }
        continue;
      }
      if (!inQuotes && (ch === '\n' || ch === '\r')) break;
      if (inQuotes) continue;
      if (ch === ',') commaCount++;
      else if (ch === '\t') tabCount++;
      else if (ch === '|') pipeCount++;
    }

    if (tabCount > commaCount && tabCount > pipeCount) return '\t';
    if (pipeCount > commaCount && pipeCount > tabCount) return '|';
    return ',';
  }

  /**
   * 解析 CSV 全文：支持引号内换行、双引号转义、CRLF/CR、BOM。
   */
  private parseContent(content: string, delimiter: string): string[][] {
    const rows: string[][] = [];
    let row: string[] = [];
    let field = '';
    let inQuotes = false;
    let fieldWasQuoted = false;

    const pushField = (): void => {
      row.push(fieldWasQuoted ? field : field.trim());
      field = '';
      fieldWasQuoted = false;
    };
    const pushRow = (): void => {
      pushField();
      if (row.some((cell) => cell.trim().length > 0)) rows.push(row);
      row = [];
    };

    for (let i = 0; i < content.length; i++) {
      const ch = content[i]!;
      if (ch === '"') {
        if (inQuotes && content[i + 1] === '"') {
          field += '"';
          i++;
        } else {
          inQuotes = !inQuotes;
          fieldWasQuoted = true;
        }
      } else if (ch === delimiter && !inQuotes) {
        pushField();
      } else if ((ch === '\n' || ch === '\r') && !inQuotes) {
        if (ch === '\r' && content[i + 1] === '\n') i++;
        pushRow();
      } else {
        field += ch;
      }
    }
    // 末尾无换行时补最后一行
    if (field.length > 0 || row.length > 0 || fieldWasQuoted) {
      pushRow();
    }

    return rows;
  }

  /** Markdown 表格单元格：转义 `|` 与换行，避免破坏列结构 */
  private escapeMarkdownCell(value: string): string {
    return value.replace(/\|/g, '\\|').replace(/\r?\n/g, '<br>');
  }

  private calculateColumnWidths(headers: string[], rows: string[][]): number[] {
    const colCount = Math.max(
      headers.length,
      ...rows.map((row) => row.length),
      1
    );
    const widths = Array.from(
      { length: colCount },
      (_, i) => (headers[i] ?? '').length
    );
    for (const row of rows) {
      for (let i = 0; i < row.length; i++) {
        widths[i] = Math.max(widths[i] ?? 0, row[i]!.length);
      }
    }
    return widths;
  }

  private toMarkdownTable(
    headers: string[],
    rows: string[][],
    widths: number[]
  ): string {
    const formatRow = (cells: string[]): string => {
      const padded = Array.from(
        { length: widths.length },
        (_, i) => cells[i] ?? ''
      );
      return `| ${padded.map((c, i) => c.padEnd(widths[i] ?? 0)).join(' | ')} |`;
    };

    const separator = `| ${widths.map((w) => '-'.repeat(Math.max(w, 3))).join(' | ')} |`;

    const lines: string[] = [];
    lines.push(formatRow(headers));
    lines.push(separator);

    for (const row of rows) {
      lines.push(formatRow(row));
    }

    return lines.join('\n');
  }
}
